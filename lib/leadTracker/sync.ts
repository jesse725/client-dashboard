// Syncs one client's GoHighLevel pipeline into the tracker mirror.
//
// READ-ONLY toward GHL (every request is a GET — see ghlSource.ts). Failures
// are isolated per client: syncClient never throws, it returns an outcome, and
// a failure writes nothing but that client's error.
//
//   1. config   — location, pipeline and key must exist; else a recorded error, no request
//   2. fetch    — stages, then every opportunity (strict; a truncated read FAILS)
//   3. apply    — one synchronous transaction (compare-before-write, events, tombstones)
//   4. appts    — best-effort appointment lookups; problems are a warning, not a failure

import { describeMissingGhlConfig, resolveApiKey } from '@/lib/ghl';
import {
  GhlCredentials, GhlError, GhlSourceDeps, RequestContext, defaultDeps,
  fetchContactAppointments, fetchPipelineOpportunities, fetchPipelineStages, pickAppointment,
} from './ghlSource';
import { applyOpportunities } from './mirror';
import { mapLimit } from './pool';
import * as repo from './repo';
import { sanitizeError } from './sanitize';
import { SyncOutcome, runtime } from './state';
import { suggestStages } from './suggest';

export type SyncTrigger = 'timer' | 'manual' | 'ui';

export const BACKFILL_DAYS = 90;
export const SYNC_BUDGET_MS = 120_000;
export const MANUAL_COOLDOWN_MS = 30_000;
export const APPOINTMENT_LOOKUPS_PER_SYNC = 40;
const APPOINTMENT_STALE_MS = 60 * 60_000;
const DAY_MS = 86_400_000;

class SyncConfigError extends Error {}

const iso = (ms: number) => new Date(ms).toISOString();

export async function syncClient(
  clientId: number,
  opts: { trigger: SyncTrigger; deps?: GhlSourceDeps } = { trigger: 'manual' },
): Promise<SyncOutcome> {
  const rt = runtime();
  const deps = opts.deps ?? defaultDeps;

  // Timer, UI catch-up and the Sync now button all share one run per client.
  const running = rt.inflight.get(clientId);
  if (running) return { ...(await running), reused: true };

  if (opts.trigger !== 'timer') {
    const last = rt.lastFinished.get(clientId);
    if (last && deps.now() - last.at < MANUAL_COOLDOWN_MS) return { ...last.outcome, reused: true };
  }

  const promise = runSync(clientId, opts.trigger, deps).finally(() => {
    rt.inflight.delete(clientId);
  });
  rt.inflight.set(clientId, promise);
  const outcome = await promise;
  rt.lastFinished.set(clientId, { at: deps.now(), outcome });
  return outcome;
}

export async function syncAllClients(
  opts: { trigger: SyncTrigger; deps?: GhlSourceDeps; concurrency?: number },
): Promise<SyncOutcome[]> {
  const ids = repo.listSyncCohortIds();
  // syncClient never throws, so one client failing can't reject the batch.
  return mapLimit(ids, opts.concurrency ?? 3, (id) => syncClient(id, { trigger: opts.trigger, deps: opts.deps }));
}

async function runSync(clientId: number, trigger: SyncTrigger, deps: GhlSourceDeps): Promise<SyncOutcome> {
  const startedMs = deps.now();
  const startIso = iso(startedMs);
  const client = repo.getSyncClient(clientId);

  const blank = (over: Partial<SyncOutcome>): SyncOutcome => ({
    clientId,
    clientName: client?.name ?? `Client #${clientId}`,
    status: 'ok',
    fetched: 0, created: 0, updated: 0, stageChanges: 0, tombstoned: 0,
    warning: null, error: null, runId: null,
    finishedAt: iso(deps.now()),
    ...over,
  });

  if (!client) return blank({ status: 'error', error: 'Client not found.' });

  repo.ensureClientState(clientId);
  repo.markAttempt(clientId, startIso);
  const runId = repo.startRun(clientId, trigger, startIso);

  try {
    const missing = describeMissingGhlConfig({ ghl_location_id: client.ghlLocationId, ghl_pipeline_id: client.ghlPipelineId });
    if (missing) throw new SyncConfigError(missing);
    const apiKey = resolveApiKey(client.ghlApiKey, repo.getAgencyGhlKey());
    if (!apiKey) throw new SyncConfigError('No GoHighLevel API key is saved for this client or for the agency.');

    const creds: GhlCredentials = { apiKey, locationId: client.ghlLocationId!, pipelineId: client.ghlPipelineId! };
    const ctx: RequestContext = { deps, deadline: startedMs + SYNC_BUDGET_MS };

    // Re-pointed at a different location/pipeline since the mirror was built:
    // the old mirror describes something else, so start over.
    const prior = repo.getClientState(clientId);
    if (prior?.ghlLocationId && (prior.ghlLocationId !== creds.locationId || prior.ghlPipelineId !== creds.pipelineId)) {
      repo.inTransaction(() => repo.resetClientMirror(clientId));
    }
    const state = repo.getClientState(clientId)!;

    const stages = await fetchPipelineStages(creds, ctx);
    const fetched = await fetchPipelineOpportunities(creds, ctx);

    const settings = repo.loadSettings();
    const nowIso = iso(deps.now());
    const scopeSince = state.scopeSince ?? iso(startedMs - BACKFILL_DAYS * DAY_MS);
    const firstSyncAt = state.firstSyncAt ?? nowIso;
    const stageNames = new Map(stages.map((s) => [s.id, s.name]));

    const applied = repo.inTransaction(() => {
      repo.upsertStages(
        clientId,
        stages,
        suggestStages(stages, {
          stage_leads: client.stageLeads, stage_contacted: client.stageContacted,
          stage_unqualified: client.stageUnqualified, stage_phone: client.stagePhone, stage_inhome: client.stageInhome,
        }, client.vertical),
      );
      return applyOpportunities({
        clientId,
        opportunities: fetched.opportunities,
        stageNames,
        scopeSinceIso: scopeSince,
        nowIso,
        settings,
        mapping: repo.mappingFor(clientId),
      });
    });

    const warning = await appointmentPass(clientId, creds, settings.timezone, ctx, deps);

    const doneIso = iso(deps.now());
    repo.markSyncOk(clientId, {
      nowIso: doneIso, warning, location: creds.locationId, pipeline: creds.pipelineId, scopeSince, firstSyncAt,
    });
    repo.finishRun(runId, {
      nowIso: doneIso, status: 'ok', fetched: fetched.fetched, created: applied.created, updated: applied.updated,
      stageChanges: applied.stageChanges, warning, error: null,
    });
    return blank({
      status: 'ok', fetched: fetched.fetched, created: applied.created, updated: applied.updated,
      stageChanges: applied.stageChanges, tombstoned: applied.tombstoned, warning, runId, finishedAt: doneIso,
    });
  } catch (e) {
    const message = sanitizeError(e);
    const doneIso = iso(deps.now());
    try {
      repo.markSyncError(clientId, doneIso, message);
      repo.finishRun(runId, {
        nowIso: doneIso, status: 'error', fetched: 0, created: 0, updated: 0, stageChanges: 0, warning: null, error: message,
      });
    } catch (inner) {
      console.error(`[leadTracker] could not record sync failure for client ${clientId}: ${sanitizeError(inner)}`);
    }
    return blank({ status: 'error', error: message, runId, finishedAt: doneIso });
  }
}

// Best-effort and bounded. A client whose token lacks the contacts scope, or a
// lookup that times out, produces a warning and leaves appointment times as
// they were — it never fails the sync (the show rate then falls back to
// stage-based eligibility).
async function appointmentPass(
  clientId: number,
  creds: GhlCredentials,
  tz: string,
  ctx: RequestContext,
  deps: GhlSourceDeps,
): Promise<string | null> {
  const nowMs = deps.now();
  const due = repo.leadsNeedingAppointment(clientId, iso(nowMs - APPOINTMENT_STALE_MS), APPOINTMENT_LOOKUPS_PER_SYNC);
  for (const lead of due) {
    try {
      const events = await fetchContactAppointments({ apiKey: creds.apiKey }, lead.ghlContactId!, tz, ctx);
      const at = pickAppointment(events, deps.now());
      repo.updateLead(lead.id, { appointmentAt: at, appointmentCheckedAt: iso(deps.now()) }, iso(deps.now()));
    } catch (e) {
      if (e instanceof GhlError && e.kind === 'auth') {
        return "Appointment times couldn't be read — the API key may need the contacts.readonly scope.";
      }
      return `Appointment times were only partly updated (${sanitizeError(e)}).`;
    }
  }
  return null;
}

// ── On-demand reads for the admin Stage mapping panel ───────────────────────
// Both use the client's saved credentials (nothing is re-entered) and are as
// strict as the sync: a failure throws instead of returning a partial answer.

function credentialsFor(clientId: number): { client: repo.SyncClient; creds: GhlCredentials } {
  const client = repo.getSyncClient(clientId);
  if (!client) throw new SyncConfigError('Client not found.');
  const missing = describeMissingGhlConfig({ ghl_location_id: client.ghlLocationId, ghl_pipeline_id: client.ghlPipelineId });
  if (missing) throw new SyncConfigError(missing);
  const apiKey = resolveApiKey(client.ghlApiKey, repo.getAgencyGhlKey());
  if (!apiKey) throw new SyncConfigError('No GoHighLevel API key is saved for this client or for the agency.');
  return { client, creds: { apiKey, locationId: client.ghlLocationId!, pipelineId: client.ghlPipelineId! } };
}

// Re-fetch the client's GHL stages and merge them into the stage list. Never
// alters a confirmed mapping; new stages arrive unmapped with a suggestion.
export async function refreshClientStages(clientId: number, deps: GhlSourceDeps = defaultDeps): Promise<{ stages: number }> {
  const { client, creds } = credentialsFor(clientId);
  const ctx: RequestContext = { deps, deadline: deps.now() + SYNC_BUDGET_MS };
  const stages = await fetchPipelineStages(creds, ctx);
  repo.inTransaction(() => {
    repo.ensureClientState(clientId);
    repo.upsertStages(
      clientId,
      stages,
      suggestStages(stages, {
        stage_leads: client.stageLeads, stage_contacted: client.stageContacted,
        stage_unqualified: client.stageUnqualified, stage_phone: client.stagePhone, stage_inhome: client.stageInhome,
      }, client.vertical),
    );
    repo.touchStagesFetched(clientId, iso(deps.now()));
  });
  return { stages: stages.length };
}

export interface LiveStageCount {
  stageId: string;
  name: string;
  position: number;
  // Every opportunity GHL currently has in this stage.
  ghlAll: number;
  // …of those, ones the tracker is meant to mirror (created on/after scope start).
  ghlInScope: number;
}

// What GHL itself says right now, per stage — for comparing against the mirror.
export async function liveStageCounts(
  clientId: number,
  deps: GhlSourceDeps = defaultDeps,
): Promise<{ stages: LiveStageCount[]; totalAll: number; totalInScope: number; scopeSince: string; fetchedAt: string }> {
  const { creds } = credentialsFor(clientId);
  const ctx: RequestContext = { deps, deadline: deps.now() + SYNC_BUDGET_MS };
  const [stages, fetched] = await Promise.all([fetchPipelineStages(creds, ctx), fetchPipelineOpportunities(creds, ctx)]);
  const scopeSince = repo.getClientState(clientId)?.scopeSince ?? iso(deps.now() - BACKFILL_DAYS * DAY_MS);

  const rows = new Map<string, LiveStageCount>();
  for (const s of stages) rows.set(s.id, { stageId: s.id, name: s.name, position: s.position, ghlAll: 0, ghlInScope: 0 });
  let totalAll = 0;
  let totalInScope = 0;
  for (const o of fetched.opportunities) {
    const key = o.stageId ?? '';
    let row = rows.get(key);
    if (!row) {
      row = { stageId: key, name: key ? '(stage no longer in the pipeline)' : '(no stage)', position: 9999, ghlAll: 0, ghlInScope: 0 };
      rows.set(key, row);
    }
    row.ghlAll++;
    totalAll++;
    if (o.createdAt >= scopeSince) {
      row.ghlInScope++;
      totalInScope++;
    }
  }
  return { stages: [...rows.values()].sort((a, b) => a.position - b.position), totalAll, totalInScope, scopeSince, fetchedAt: iso(deps.now()) };
}
