// Applies what GoHighLevel said onto the mirror. Synchronous (better-sqlite3 is),
// so callers run it inside one transaction and nothing here ever awaits —
// the network read has already finished before any of this starts.
//
// Two entry points share one derivation (derive.ts):
//   applyOpportunities  — a fresh, COMPLETE read of the pipeline
//   rederiveClient      — the mapping or settings changed; recompute from stored facts

import { deriveLead, DeriveContext } from './derive';
import { TrackerOpportunity } from './ghlSource';
import * as repo from './repo';
import { EventRow, LeadRow } from './repo';
import { StageKey } from './stages';
import { TrackerSettings } from './settings';

// A tracked lead that is absent from this many consecutive complete reads is
// treated as deleted/moved in GHL and hidden.
export const TOMBSTONE_AFTER_MISSES = 3;

export interface ApplyResult {
  created: number;
  updated: number;
  // Leads whose canonical stage moved (a first sighting is not a "change").
  stageChanges: number;
  tombstoned: number;
  restored: number;
}

// The lead's recorded history as canonical stages, read through the CURRENT
// mapping so a corrected mapping relabels the past instead of keeping the old
// meaning. Falls back to what was recorded when a raw id isn't mapped.
export function effectiveHistory(events: readonly EventRow[], mapping: ReadonlyMap<string, StageKey | null>): StageKey[] {
  return events.map((e) => (e.toGhlStageId ? mapping.get(e.toGhlStageId) ?? null : null) ?? e.toStage);
}

function ctxFor(settings: TrackerSettings, mapping: ReadonlyMap<string, StageKey | null>, nowIso: string): DeriveContext {
  return { mapping, standards: settings.standards, timezone: settings.timezone, nowIso };
}

export function applyOpportunities(args: {
  clientId: number;
  opportunities: readonly TrackerOpportunity[];
  stageNames: ReadonlyMap<string, string>;
  scopeSinceIso: string;
  nowIso: string;
  settings: TrackerSettings;
  mapping: ReadonlyMap<string, StageKey | null>;
}): ApplyResult {
  const { clientId, opportunities, stageNames, scopeSinceIso, nowIso, settings, mapping } = args;
  const ctx = ctxFor(settings, mapping, nowIso);
  const existing = repo.leadsByOpportunity(clientId);
  const events = repo.eventsByLead(clientId);
  const seen = new Set<string>();
  const out: ApplyResult = { created: 0, updated: 0, stageChanges: 0, tombstoned: 0, restored: 0 };

  for (const opp of opportunities) {
    const ex = existing.get(opp.id);
    // Before tracking began: not mirrored (unless it already is).
    if (!ex && opp.createdAt < scopeSinceIso) continue;
    seen.add(opp.id);

    const history = ex ? effectiveHistory(events.get(ex.id) ?? [], mapping) : [];
    const d = deriveLead(
      {
        ghlStageId: opp.stageId,
        ghlStageChangedAt: opp.stageChangedAt,
        createdAt: opp.createdAt,
        prev: ex ? { currentStage: ex.currentStage, stageChangedAt: ex.stageChangedAt } : null,
        history,
      },
      ctx,
    );
    const stageName = opp.stageId ? stageNames.get(opp.stageId) ?? null : null;

    if (!ex) {
      const id = repo.insertLead({
        clientId,
        ghlOpportunityId: opp.id,
        ghlContactId: opp.contactId,
        contactName: opp.contactName,
        source: opp.source,
        ghlStageId: opp.stageId,
        ghlStageName: stageName,
        ghlStatus: opp.status,
        ghlStageChangedAt: opp.stageChangedAt,
        currentStage: d.currentStage,
        createdAt: opp.createdAt,
        stageChangedAt: d.stageChangedAt,
        appointmentAt: null,
        appointmentCheckedAt: null,
        reachedOrder: d.reachedOrder,
        callbackDueAt: d.callbackDueAt,
        firstSeenAt: nowIso,
        missedSyncs: 0,
        removedAt: null,
        updatedAt: nowIso,
      });
      out.created++;
      if (d.currentStage) {
        repo.insertEvent({
          leadId: id, fromStage: null, toStage: d.currentStage, fromGhlStageId: null, toGhlStageId: opp.stageId,
          occurredAt: d.stageChangedAt, detectedAt: nowIso,
        });
      }
      continue;
    }

    // Compare-before-write: an unchanged lead costs nothing, so re-running a
    // sync against the same data changes no rows and writes no events.
    const patch: Record<string, string | number | null> = {};
    const set = (key: string, cur: string | number | null, next: string | number | null) => {
      if (cur !== next) patch[key] = next;
    };
    set('ghlContactId', ex.ghlContactId, opp.contactId);
    set('contactName', ex.contactName, opp.contactName);
    set('source', ex.source, opp.source);
    set('ghlStageId', ex.ghlStageId, opp.stageId);
    set('ghlStageName', ex.ghlStageName, stageName);
    set('ghlStatus', ex.ghlStatus, opp.status);
    set('ghlStageChangedAt', ex.ghlStageChangedAt, opp.stageChangedAt);
    set('currentStage', ex.currentStage, d.currentStage);
    set('stageChangedAt', ex.stageChangedAt, d.stageChangedAt);
    set('reachedOrder', ex.reachedOrder, d.reachedOrder);
    set('callbackDueAt', ex.callbackDueAt, d.callbackDueAt);
    if (ex.missedSyncs !== 0) patch.missedSyncs = 0;
    if (ex.removedAt !== null) { patch.removedAt = null; out.restored++; }

    if (Object.keys(patch).length > 0) {
      repo.updateLead(ex.id, patch, nowIso);
      out.updated++;
    }
    if (d.canonicalChanged && d.currentStage) {
      repo.insertEvent({
        leadId: ex.id, fromStage: ex.currentStage, toStage: d.currentStage,
        fromGhlStageId: ex.ghlStageId, toGhlStageId: opp.stageId,
        occurredAt: d.stageChangedAt, detectedAt: nowIso,
      });
      if (ex.currentStage !== null) out.stageChanges++;
    }
  }

  // Only a COMPLETE read reaches this function (a truncated one throws before),
  // so absence really means "no longer in the pipeline".
  for (const ex of existing.values()) {
    if (seen.has(ex.ghlOpportunityId) || ex.removedAt !== null) continue;
    const misses = ex.missedSyncs + 1;
    if (misses >= TOMBSTONE_AFTER_MISSES) {
      repo.updateLead(ex.id, { missedSyncs: misses, removedAt: nowIso }, nowIso);
      out.tombstoned++;
    } else {
      repo.updateLead(ex.id, { missedSyncs: misses }, nowIso);
    }
  }

  return out;
}

// Recompute one client's derived fields from what is already stored — after an
// admin edits the stage mapping, or any setting that feeds a derivation.
// Never edits an event. Where the (re-read) history no longer ends at the
// lead's current stage — or the lead has no history at all because its stage
// only just became mapped — one catch-up event is appended so the history stays
// coherent.
export function rederiveClient(clientId: number, nowIso: string): { updated: number; events: number } {
  const settings = repo.loadSettings();
  const mapping = repo.mappingFor(clientId);
  const ctx = ctxFor(settings, mapping, nowIso);
  const events = repo.eventsByLead(clientId);
  let updated = 0;
  let added = 0;

  for (const lead of repo.allLeadsForClient(clientId)) {
    const evs = events.get(lead.id) ?? [];
    const history = effectiveHistory(evs, mapping);
    const d = deriveLead(
      {
        ghlStageId: lead.ghlStageId,
        ghlStageChangedAt: lead.ghlStageChangedAt,
        createdAt: lead.createdAt,
        prev: { currentStage: lead.currentStage, stageChangedAt: lead.stageChangedAt },
        history,
        moveObserved: false,
      },
      ctx,
    );

    const patch: Record<string, string | number | null> = {};
    const set = (key: string, cur: string | number | null, next: string | number | null) => {
      if (cur !== next) patch[key] = next;
    };
    set('currentStage', lead.currentStage, d.currentStage);
    set('stageChangedAt', lead.stageChangedAt, d.stageChangedAt);
    set('reachedOrder', lead.reachedOrder, d.reachedOrder);
    set('callbackDueAt', lead.callbackDueAt, d.callbackDueAt);
    if (Object.keys(patch).length > 0) {
      repo.updateLead(lead.id, patch, nowIso);
      updated++;
    }

    if (d.currentStage) {
      const last = history.length > 0 ? history[history.length - 1] : null;
      if (last !== d.currentStage) {
        repo.insertEvent({
          leadId: lead.id, fromStage: last, toStage: d.currentStage,
          fromGhlStageId: evs.length > 0 ? evs[evs.length - 1].toGhlStageId : null,
          toGhlStageId: lead.ghlStageId, occurredAt: d.stageChangedAt, detectedAt: nowIso,
        });
        added++;
      }
    }
  }
  return { updated, events: added };
}

export function rederiveAllClients(nowIso: string): void {
  for (const c of repo.listClientRefs()) {
    if (repo.getClientState(c.id)) rederiveClient(c.id, nowIso);
  }
}

// Used by tests and the invariant check: what a fresh derivation says each
// stored lead should look like right now.
export function expectedDerived(lead: LeadRow, events: readonly EventRow[], settings: TrackerSettings, mapping: ReadonlyMap<string, StageKey | null>, nowIso: string) {
  return deriveLead(
    {
      ghlStageId: lead.ghlStageId,
      ghlStageChangedAt: lead.ghlStageChangedAt,
      createdAt: lead.createdAt,
      prev: { currentStage: lead.currentStage, stageChangedAt: lead.stageChangedAt },
      history: effectiveHistory(events, mapping),
      moveObserved: false,
    },
    ctxFor(settings, mapping, nowIso),
  );
}
