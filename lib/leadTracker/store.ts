// The Lead Tracker's session-facing API. EVERY function takes a TrackerActor
// first and asserts its level before touching anything — so even a route that
// forgot its guard could not read tracker data without one, and a team actor is
// refused the admin-only operations here regardless of what the route did.
//
// Nothing outside this file (and the system-level sync) should call repo.ts;
// a static test enforces that.

import { TrackerActor, TrackerInputError, assertAdmin, assertView } from './access';
import { toCsv } from './csv';
import { Flag, evaluateFlags } from './flags';
import { effectiveHistory, rederiveAllClients, rederiveClient } from './mirror';
import { computeFunnel } from './rates';
import * as repo from './repo';
import { LeadListRow, LeadQuery, SORT_KEYS, SortKey } from './repo';
import { sanitizeError } from './sanitize';
import {
  DEFAULT_GHL_APP_BASE_URL, SettingsPatch, TrackerSettings, validateSettingsPatch,
} from './settings';
import { CALL_PRIORITY, STAGE_KEYS, StageKey, STAGE_LABELS, isStageKey } from './stages';
import { runtime } from './state';
import { startBackgroundCycle } from './scheduler';
import { liveStageCounts, refreshClientStages, syncClient } from './sync';
import { zonedWallToInstantMs } from './tz';
import type {
  LeadDetail, LeadDto, LeadHistoryItem, LeadsPage, MappingResponse, OverviewClient, OverviewResponse,
  ReconcileResponse, StageCounts, SyncResultDto,
} from './types';

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
export const WINDOW_OPTIONS = [7, 30, 90] as const;
export const DEFAULT_WINDOW = 30;
export const PAGE_SIZE_DEFAULT = 50;
export const PAGE_SIZE_MAX = 100;
const EXPORT_ROW_CAP = 50_000;

const iso = (ms: number) => new Date(ms).toISOString();

function zeroCounts(): StageCounts {
  return Object.fromEntries([...STAGE_KEYS, 'unmapped'].map((k) => [k, 0])) as StageCounts;
}

function group<T extends { clientId: number }>(rows: T[]): Map<number, T[]> {
  const m = new Map<number, T[]>();
  for (const r of rows) {
    const l = m.get(r.clientId);
    if (l) l.push(r); else m.set(r.clientId, [r]);
  }
  return m;
}

// ── Overview ─────────────────────────────────────────────────────────────────
export function getOverview(actor: TrackerActor | null, windowDays: number = DEFAULT_WINDOW, nowMs: number = Date.now()): OverviewResponse {
  assertView(actor);
  const days = (WINDOW_OPTIONS as readonly number[]).includes(windowDays) ? windowDays : DEFAULT_WINDOW;
  const nowIso = iso(nowMs);
  const settings = repo.loadSettings();
  const windowStartIso = iso(nowMs - days * DAY_MS);
  const recentStartIso = iso(nowMs - settings.noRecentLeadsDays * DAY_MS);

  const clients = repo.listClientRefs();
  const states = repo.listClientStates();
  const windowLeads = group(repo.leadsCreatedSince(windowStartIso));
  const recent = repo.recentLeadCounts(recentStartIso);
  const action = group(repo.openLeadsInStages(['new', 'showed']));
  const mappingSummaries = repo.mappingSummaryByClient();

  let newestSyncMs: number | null = null;
  const rows: OverviewClient[] = clients.map((c) => {
    const st = states.get(c.id) ?? null;
    const lastSyncMs = st?.lastSyncAt ? Date.parse(st.lastSyncAt) : null;
    if (lastSyncMs !== null && (newestSyncMs === null || lastSyncMs > newestSyncMs)) newestSyncMs = lastSyncMs;
    const minutesSinceSuccess = lastSyncMs !== null ? Math.max(0, (nowMs - lastSyncMs) / MINUTE_MS) : null;
    const churned = c.clientStatus === 'Churned';

    const leads = windowLeads.get(c.id) ?? [];
    const funnel = computeFunnel(leads, nowIso);
    const byStage = zeroCounts();
    for (const l of leads) byStage[l.currentStage ?? 'unmapped']++;

    // Ages are judged as of the client's last successful sync, not "now".
    let waitingCount = 0, oldestWaiting: number | null = null;
    let missingCount = 0, oldestMissing: number | null = null;
    if (lastSyncMs !== null) {
      for (const a of action.get(c.id) ?? []) {
        const age = lastSyncMs - Date.parse(a.stageChangedAt);
        if (a.stage === 'new' && age > settings.leadsWaitingMinutes * MINUTE_MS) {
          waitingCount++;
          oldestWaiting = Math.max(oldestWaiting ?? 0, age / MINUTE_MS);
        }
        if (a.stage === 'showed' && age > settings.resultsMissingDays * DAY_MS) {
          missingCount++;
          oldestMissing = Math.max(oldestMissing ?? 0, age / DAY_MS);
        }
      }
    }

    const sc = mappingSummaries.get(c.id) ?? { total: 0, unmapped: 0, unmappedNames: [] };
    const provisional = st?.firstSyncAt ? windowStartIso < st.firstSyncAt : false;

    const flags: Flag[] = churned ? [] : evaluateFlags({
      settings,
      funnel,
      leadsInWindow: leads.length,
      leadsInRecentDays: recent.get(c.id) ?? 0,
      waitingCount,
      oldestWaitingMinutes: oldestWaiting,
      resultsMissingCount: missingCount,
      oldestResultsMissingDays: oldestMissing,
      sync: {
        status: st?.syncStatus ?? 'never',
        lastSyncAt: st?.lastSyncAt ?? null,
        lastError: st?.syncError ?? null,
        minutesSinceSuccess,
      },
      mappingComplete: sc.unmapped === 0,
      unmappedStages: sc.unmapped,
      unmappedStageNames: sc.unmappedNames,
      dateLaunched: c.dateLaunched,
      nowIso,
      provisional,
    });

    return {
      clientId: c.id,
      name: c.name,
      clientStatus: c.clientStatus,
      churned,
      leads: leads.length,
      byStage,
      rates: { contact: funnel.contact, booking: funnel.booking, show: funnel.show, close: funnel.close },
      provisional,
      syncStatus: st?.syncStatus ?? 'never',
      syncError: st?.syncError ?? null,
      syncWarning: st?.syncWarning ?? null,
      lastSyncAt: st?.lastSyncAt ?? null,
      minutesSinceSuccess,
      mappingComplete: sc.unmapped === 0,
      unmappedStages: sc.unmapped,
      totalStages: sc.total,
      waitingCount,
      resultsMissingCount: missingCount,
      flags,
    };
  });

  // Active clients first, churned out of sight at the bottom (names already sorted).
  rows.sort((a, b) => Number(a.churned) - Number(b.churned));

  return {
    viewer: { level: actor.level },
    asOf: nowIso,
    windowDays: days,
    clients: rows,
    minutesSinceAnySync: newestSyncMs !== null ? Math.max(0, (nowMs - newestSyncMs) / MINUTE_MS) : null,
    syncRunning: runtime().cycleRunning || runtime().inflight.size > 0,
    thresholds: {
      noRecentLeadsDays: settings.noRecentLeadsDays,
      leadsWaitingMinutes: settings.leadsWaitingMinutes,
      resultsMissingDays: settings.resultsMissingDays,
      targetContactPct: settings.targetContactPct,
      targetBookingPct: settings.targetBookingPct,
      targetShowPct: settings.targetShowPct,
      minSample: settings.minSample,
    },
  };
}

// ── Lead pool ────────────────────────────────────────────────────────────────
export interface LeadsParams {
  clientId?: number;
  stage?: StageKey | 'unmapped';
  source?: string;
  // YYYY-MM-DD, inclusive, in the tracker's configured timezone.
  from?: string;
  to?: string;
  q?: string;
  tab?: 'all' | 'needs_call';
  sort?: SortKey;
  dir?: 'asc' | 'desc';
  page?: number;
  pageSize?: number;
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

// Query string → validated params. Anything malformed is a 400, never a guess.
export function parseLeadsParams(sp: URLSearchParams): LeadsParams {
  const p: LeadsParams = {};
  const client = sp.get('client');
  if (client) {
    if (!/^\d+$/.test(client)) throw new TrackerInputError('client must be a client id.');
    p.clientId = Number(client);
  }
  const stage = sp.get('stage');
  if (stage) {
    if (stage !== 'unmapped' && !isStageKey(stage)) throw new TrackerInputError('Unknown stage.');
    p.stage = stage as StageKey | 'unmapped';
  }
  const source = sp.get('source');
  if (source) p.source = source.slice(0, 80);
  for (const key of ['from', 'to'] as const) {
    const v = sp.get(key);
    if (v) {
      if (!DATE_ONLY.test(v)) throw new TrackerInputError(`${key} must be a date like 2026-10-31.`);
      p[key] = v;
    }
  }
  const q = sp.get('q');
  if (q) p.q = q.slice(0, 80);
  const tab = sp.get('tab');
  if (tab) {
    if (tab !== 'all' && tab !== 'needs_call') throw new TrackerInputError('Unknown tab.');
    p.tab = tab;
  }
  const sort = sp.get('sort');
  if (sort) {
    if (!(SORT_KEYS as readonly string[]).includes(sort)) throw new TrackerInputError('Unknown sort.');
    p.sort = sort as SortKey;
  }
  const dir = sp.get('dir');
  if (dir) {
    if (dir !== 'asc' && dir !== 'desc') throw new TrackerInputError('dir must be asc or desc.');
    p.dir = dir;
  }
  const page = sp.get('page');
  if (page) {
    if (!/^\d+$/.test(page) || Number(page) < 1) throw new TrackerInputError('page must be 1 or more.');
    p.page = Number(page);
  }
  const size = sp.get('pageSize');
  if (size) {
    if (!/^\d+$/.test(size) || Number(size) < 1) throw new TrackerInputError('pageSize must be a positive number.');
    p.pageSize = Math.min(PAGE_SIZE_MAX, Number(size));
  }
  return p;
}

function toQuery(p: LeadsParams, tz: string): LeadQuery {
  const q: LeadQuery = {};
  if (p.clientId !== undefined) q.clientId = p.clientId;
  if (p.stage) q.stage = p.stage;
  if (p.source) q.source = p.source;
  if (p.q) q.q = p.q;
  if (p.tab === 'needs_call') q.needsCall = true;
  const day = (s: string) => {
    const [y, m, d] = s.split('-').map(Number);
    return { year: y, month: m, day: d };
  };
  if (p.from) q.createdFrom = iso(zonedWallToInstantMs(day(p.from), tz));
  if (p.to) {
    // Inclusive of the whole "to" day.
    const t = day(p.to);
    q.createdTo = iso(zonedWallToInstantMs({ ...t, day: t.day + 1 }, tz));
  }
  return q;
}

function priorityOrder(settings: TrackerSettings): StageKey[] {
  const clocked = STAGE_KEYS.filter((k) => settings.standards[k].unit !== 'none' && !CALL_PRIORITY.includes(k));
  return [...CALL_PRIORITY, ...clocked];
}

function ghlUrl(base: string, locationId: string | null, opportunityId: string): string | null {
  if (!locationId) return null;
  return `${base.replace(/\/+$/, '')}/v2/location/${encodeURIComponent(locationId)}/opportunities/list/${encodeURIComponent(opportunityId)}?tab=OpportunityDetails`;
}

function toLeadDto(r: LeadListRow, nowMs: number, base: string): LeadDto {
  const ref = r.clientLastSyncAt ? Date.parse(r.clientLastSyncAt) : nowMs;
  const open = r.ghlStatus === null || r.ghlStatus === 'open';
  const dueMs = r.callbackDueAt ? Date.parse(r.callbackDueAt) : null;
  const overdue = open && r.currentStage !== null && dueMs !== null && dueMs <= ref;
  return {
    id: r.id,
    clientId: r.clientId,
    clientName: r.clientName,
    contactName: r.contactName,
    stage: r.currentStage,
    ghlStageName: r.ghlStageName,
    ghlStatus: r.ghlStatus,
    ghlStageChangedAt: r.ghlStageChangedAt,
    source: r.source,
    createdAt: r.createdAt,
    stageChangedAt: r.stageChangedAt,
    appointmentAt: r.appointmentAt,
    callbackDueAt: r.callbackDueAt,
    overdue,
    overdueMinutes: overdue && dueMs !== null ? Math.max(0, Math.round((ref - dueMs) / MINUTE_MS)) : 0,
    ghlUrl: ghlUrl(base, r.clientLocationId, r.ghlOpportunityId),
  };
}

export function listLeadsPage(actor: TrackerActor | null, params: LeadsParams, nowMs: number = Date.now()): LeadsPage {
  assertView(actor);
  const settings = repo.loadSettings();
  const nowIso = iso(nowMs);
  const q = toQuery(params, settings.timezone);
  const pageSize = Math.min(PAGE_SIZE_MAX, Math.max(1, params.pageSize ?? PAGE_SIZE_DEFAULT));
  const total = repo.countLeads(q, nowIso);
  const lastPage = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(Math.max(1, params.page ?? 1), lastPage);

  const rows = repo.listLeads(q, nowIso, {
    sort: params.sort ?? 'created',
    dir: params.dir ?? 'desc',
    limit: pageSize,
    offset: (page - 1) * pageSize,
    priorityOrder: priorityOrder(settings),
  });
  const src = repo.distinctSources(params.clientId);

  return {
    viewer: { level: actor.level },
    asOf: nowIso,
    total,
    page,
    pageSize,
    rows: rows.map((r) => toLeadDto(r, nowMs, settings.ghlAppBaseUrl || DEFAULT_GHL_APP_BASE_URL)),
    stageSummary: repo.stageSummary(q, nowIso),
    sources: src.sources,
    hasNoSource: src.hasNone,
    clients: repo.listClientRefs().map((c) => ({ id: c.id, name: c.name })),
  };
}

export function getLeadDetail(actor: TrackerActor | null, leadId: number, nowMs: number = Date.now()): LeadDetail {
  assertView(actor);
  const row = repo.getLeadListRow(leadId);
  if (!row) throw new TrackerInputError('Lead not found.', 404);
  const settings = repo.loadSettings();
  const mapping = repo.mappingFor(row.clientId);
  const events = repo.eventsForLead(leadId);
  const eff = effectiveHistory(events, mapping);

  // Effective stages, with consecutive repeats collapsed (a corrected mapping
  // can make two recorded moves mean the same thing).
  const history: LeadHistoryItem[] = [];
  let prev: StageKey | null = null;
  events.forEach((e, i) => {
    const to = eff[i];
    if (to === prev) return;
    history.push({ from: prev, to, occurredAt: e.occurredAt, detectedAt: e.detectedAt });
    prev = to;
  });

  const dto = toLeadDto(row, nowMs, settings.ghlAppBaseUrl || DEFAULT_GHL_APP_BASE_URL);
  return {
    ...dto,
    history,
    standard: row.currentStage ? settings.standards[row.currentStage] : null,
    firstSeenAt: row.firstSeenAt,
  };
}

// Admin only. Exports the WHOLE filtered view (not just the current page),
// built from the same filter as the list.
export function exportLeadsCsv(actor: TrackerActor | null, params: LeadsParams, nowMs: number = Date.now()): string {
  assertAdmin(actor);
  const settings = repo.loadSettings();
  const nowIso = iso(nowMs);
  const q = toQuery(params, settings.timezone);
  const rows = repo.listLeads(q, nowIso, {
    sort: params.sort ?? 'created',
    dir: params.dir ?? 'desc',
    limit: EXPORT_ROW_CAP,
    priorityOrder: priorityOrder(settings),
  });
  const base = settings.ghlAppBaseUrl || DEFAULT_GHL_APP_BASE_URL;
  const out: unknown[][] = [[
    'Contact', 'Client', 'Stage', 'GHL stage', 'GHL status', 'Hours in stage', 'Stage changed', 'Source',
    'Created', 'Appointment', 'Call-back due', 'Overdue', 'GHL link',
  ]];
  for (const r of rows) {
    const d = toLeadDto(r, nowMs, base);
    out.push([
      d.contactName,
      d.clientName,
      d.stage ? STAGE_LABELS[d.stage] : 'Unmapped',
      d.ghlStageName ?? '',
      d.ghlStatus ?? '',
      Math.round(((nowMs - Date.parse(d.stageChangedAt)) / 3_600_000) * 10) / 10,
      d.stageChangedAt,
      d.source ?? '',
      d.createdAt,
      d.appointmentAt ?? '',
      d.callbackDueAt ?? '',
      d.overdue,
      d.ghlUrl ?? '',
    ]);
  }
  return toCsv(out);
}

// ── Settings (admin) ─────────────────────────────────────────────────────────
export function getSettings(actor: TrackerActor | null): TrackerSettings {
  assertAdmin(actor);
  return repo.loadSettings();
}

export function updateSettings(actor: TrackerActor | null, input: unknown, nowMs: number = Date.now()): TrackerSettings {
  assertAdmin(actor);
  const v = validateSettingsPatch(input);
  if (!v.ok) throw new TrackerInputError(v.error);
  const patch: SettingsPatch = v.value;
  const nowIso = iso(nowMs);
  // Standards and timezone feed every lead's call-back due time, so a change
  // re-derives them all, atomically with the save.
  return repo.inTransaction(() => {
    const saved = repo.saveSettings(patch, actor.email, nowIso);
    rederiveAllClients(nowIso);
    return saved;
  });
}

// ── Stage mapping (admin) ────────────────────────────────────────────────────
export function getMapping(actor: TrackerActor | null, clientId: number): MappingResponse {
  assertAdmin(actor);
  const client = repo.getClientRef(clientId);
  if (!client) throw new TrackerInputError('Client not found.', 404);
  const state = repo.getClientState(clientId);
  const counts = repo.countByGhlStage(clientId);
  const stages = repo.listStageMap(clientId).map((s) => ({
    ghlStageId: s.ghlStageId,
    name: s.name,
    position: s.position,
    canonicalStage: s.canonicalStage,
    suggestedStage: s.suggestedStage,
    confirmed: s.canonicalStage !== null && s.confirmedAt !== null,
    confirmedBy: s.confirmedBy,
    active: s.active,
    leadCount: counts.get(s.ghlStageId) ?? 0,
  }));
  const unmapped = stages.filter((s) => s.active && s.canonicalStage === null).length;
  const names = new Map(repo.listClientRefs().map((c) => [c.id, c.name]));
  return {
    client: { id: client.id, name: client.name },
    stages,
    complete: stages.some((s) => s.active) && unmapped === 0,
    unmapped,
    syncStatus: state?.syncStatus ?? 'never',
    syncError: state?.syncError ?? null,
    lastSyncAt: state?.lastSyncAt ?? null,
    identicalClients: repo.clientsWithIdenticalStages(clientId).map((id) => ({ id, name: names.get(id) ?? `Client #${id}` })),
  };
}

export function saveMapping(
  actor: TrackerActor | null,
  clientId: number,
  input: unknown,
  nowMs: number = Date.now(),
): MappingResponse {
  assertAdmin(actor);
  if (!repo.getClientRef(clientId)) throw new TrackerInputError('Client not found.', 404);
  const list = (input as { assignments?: unknown })?.assignments;
  if (!Array.isArray(list) || list.length === 0) throw new TrackerInputError('Send at least one stage assignment.');

  const known = new Set(repo.listStageMap(clientId).map((s) => s.ghlStageId));
  const assignments: { ghlStageId: string; canonicalStage: StageKey }[] = [];
  for (const a of list as { ghlStageId?: unknown; canonicalStage?: unknown }[]) {
    if (typeof a?.ghlStageId !== 'string' || !known.has(a.ghlStageId)) throw new TrackerInputError('That stage does not belong to this client.');
    if (!isStageKey(a.canonicalStage)) throw new TrackerInputError('Choose one of the tracker stages.');
    assignments.push({ ghlStageId: a.ghlStageId, canonicalStage: a.canonicalStage });
  }

  const nowIso = iso(nowMs);
  repo.inTransaction(() => {
    repo.setMapping(clientId, assignments, actor.email, nowIso);
    rederiveClient(clientId, nowIso);
  });
  return getMapping(actor, clientId);
}

export async function refreshMapping(actor: TrackerActor | null, clientId: number): Promise<MappingResponse> {
  assertAdmin(actor);
  if (!repo.getClientRef(clientId)) throw new TrackerInputError('Client not found.', 404);
  try {
    await refreshClientStages(clientId);
  } catch (e) {
    throw new TrackerInputError(sanitizeError(e), 409);
  }
  return getMapping(actor, clientId);
}

// Copies THIS client's confirmed mappings onto other clients whose pipeline has
// exactly the same stage names. Only fills stages the target hasn't mapped yet —
// an admin's explicit choice on another client is never overwritten.
export function copyMapping(
  actor: TrackerActor | null,
  clientId: number,
  input: unknown,
  nowMs: number = Date.now(),
): { copiedTo: { clientId: number; stages: number }[] } {
  assertAdmin(actor);
  if (!repo.getClientRef(clientId)) throw new TrackerInputError('Client not found.', 404);
  const ids = (input as { targetClientIds?: unknown })?.targetClientIds;
  if (!Array.isArray(ids) || ids.length === 0 || !ids.every((n) => Number.isInteger(n))) {
    throw new TrackerInputError('Choose at least one client to copy to.');
  }
  const eligible = new Set(repo.clientsWithIdenticalStages(clientId));
  for (const id of ids as number[]) {
    if (!eligible.has(id)) throw new TrackerInputError('That client does not have identical stage names.');
  }

  const source = repo.listStageMap(clientId).filter((s) => s.active && s.canonicalStage !== null);
  const byName = new Map(source.map((s) => [s.name.trim().toLowerCase(), s.canonicalStage as StageKey]));
  const nowIso = iso(nowMs);
  const copiedTo: { clientId: number; stages: number }[] = [];

  repo.inTransaction(() => {
    for (const target of ids as number[]) {
      const assignments = repo.listStageMap(target)
        .filter((s) => s.active && s.canonicalStage === null)
        .flatMap((s) => {
          const stage = byName.get(s.name.trim().toLowerCase());
          return stage ? [{ ghlStageId: s.ghlStageId, canonicalStage: stage }] : [];
        });
      if (assignments.length > 0) {
        repo.setMapping(target, assignments, actor.email, nowIso);
        rederiveClient(target, nowIso);
      }
      copiedTo.push({ clientId: target, stages: assignments.length });
    }
  });
  return { copiedTo };
}

// Admin: what GHL says right now vs what the tracker holds, per stage. The
// pre-rollout check on a real client.
export async function reconcile(actor: TrackerActor | null, clientId: number): Promise<ReconcileResponse> {
  assertAdmin(actor);
  const client = repo.getClientRef(clientId);
  if (!client) throw new TrackerInputError('Client not found.', 404);
  let live;
  try {
    live = await liveStageCounts(clientId);
  } catch (e) {
    throw new TrackerInputError(sanitizeError(e), 409);
  }
  const tracked = repo.countByGhlStage(clientId);
  const rows = live.stages.map((s) => {
    const t = tracked.get(s.stageId) ?? 0;
    return { stageId: s.stageId, name: s.name, ghlAll: s.ghlAll, ghlInScope: s.ghlInScope, tracker: t, difference: t - s.ghlInScope };
  });
  // Tracked leads sitting in a stage GHL no longer reports at all.
  for (const [id, n] of tracked) {
    if (!rows.some((r) => r.stageId === id)) {
      rows.push({ stageId: id, name: '(stage not in GHL any more)', ghlAll: 0, ghlInScope: 0, tracker: n, difference: n });
    }
  }
  const totals = rows.reduce(
    (a, r) => ({ ghlAll: a.ghlAll + r.ghlAll, ghlInScope: a.ghlInScope + r.ghlInScope, tracker: a.tracker + r.tracker, difference: a.difference + r.difference }),
    { ghlAll: 0, ghlInScope: 0, tracker: 0, difference: 0 },
  );
  return {
    client: { id: client.id, name: client.name },
    fetchedAt: live.fetchedAt,
    lastSyncAt: repo.getClientState(clientId)?.lastSyncAt ?? null,
    scopeSince: live.scopeSince,
    rows,
    totals,
  };
}

// ── Sync (admin + team) ──────────────────────────────────────────────────────
export async function syncNow(actor: TrackerActor | null, clientId: number): Promise<SyncResultDto> {
  assertView(actor);
  if (!repo.getClientRef(clientId)) throw new TrackerInputError('Client not found.', 404);
  const o = await syncClient(clientId, { trigger: 'manual' });
  return {
    clientId: o.clientId, clientName: o.clientName, status: o.status, fetched: o.fetched, created: o.created,
    updated: o.updated, stageChanges: o.stageChanges, warning: o.warning, error: o.error,
    finishedAt: o.finishedAt, reused: !!o.reused,
  };
}

// The UI's catch-up when the background timer seems not to be running: starts a
// pass over every client and returns immediately.
export function syncAllInBackground(actor: TrackerActor | null): { started: boolean } {
  assertView(actor);
  return { started: startBackgroundCycle('ui') };
}
