// The Lead Tracker's session-facing API. EVERY function takes a TrackerActor
// first and asserts its level before touching anything — so even a route that
// forgot its guard could not read tracker data without one, and a team actor is
// refused the admin-only operations here regardless of what the route did.
//
// Nothing outside this file (and the system-level sync) should call repo.ts;
// a static test enforces that.

import {
  BillingAlert, BillingDeps, billingAlertsByClient, billingMonitorSummary, billingRuntime, defaultBillingDeps,
  listBillingAlerts, runBillingPass,
} from '../metaBilling';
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
import { CALL_PRIORITY, STAGE_KEYS, StageKey, isStageKey, stageLabelsFor } from './stages';
import { runtime } from './state';
import { startBackgroundCycle } from './scheduler';
import { liveStageCounts, refreshClientStages, syncClient } from './sync';
import { zonedWallToInstantMs } from './tz';
import type {
  AlertsResponse, BillingAlertDto, LeadDetail, LeadDto, LeadHistoryItem, LeadsPage, MappingResponse, OverviewClient,
  OverviewResponse, ReconcileResponse, SetupGroup, SetupPreview, SetupResult, StageCounts, SyncResultDto,
} from './types';
import type { GhlSourceDeps } from './ghlSource';
import { mapLimit } from './pool';
import { Side, parseSide } from '@/lib/side';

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
// side: only that side's clients (AV or ALF); omitted = everyone.
export function getOverview(actor: TrackerActor | null, windowDays: number = DEFAULT_WINDOW, nowMs: number = Date.now(), side?: Side): OverviewResponse {
  assertView(actor);
  const days = (WINDOW_OPTIONS as readonly number[]).includes(windowDays) ? windowDays : DEFAULT_WINDOW;
  const nowIso = iso(nowMs);
  const settings = repo.loadSettings();
  const windowStartIso = iso(nowMs - days * DAY_MS);
  const recentStartIso = iso(nowMs - settings.noRecentLeadsDays * DAY_MS);

  const clients = repo.listClientRefs(side);
  const states = repo.listClientStates();
  const windowLeads = group(repo.leadsCreatedSince(windowStartIso));
  const recent = repo.recentLeadCounts(recentStartIso);
  const action = group(repo.openLeadsInStages(['new', 'showed']));
  const mappingSummaries = repo.mappingSummaryByClient();
  const billing = billingAlertsByClient();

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
      metaAlert: (() => {
        const a = billing.get(c.id);
        return a ? { kind: a.kind, severity: a.severity, headline: a.headline, detail: a.detail, since: a.since } : null;
      })(),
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
  // Only this side's clients (AV or ALF).
  side?: Side;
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
  const sideParam = sp.get('side');
  if (sideParam) {
    const side = parseSide(sideParam);
    if (!side) throw new TrackerInputError('side must be av or alf.');
    p.side = side;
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
  if (p.side) q.side = p.side;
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
  const src = repo.distinctSources(params.clientId, params.side);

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
    clients: repo.listClientRefs(params.side).map((c) => ({ id: c.id, name: c.name })),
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
  const labels = stageLabelsFor(params.side);
  const out: unknown[][] = [[
    'Contact', 'Client', 'Stage', 'GHL stage', 'GHL status', 'Hours in stage', 'Stage changed', 'Source',
    'Created', 'Appointment', 'Call-back due', 'Overdue', 'GHL link',
  ]];
  for (const r of rows) {
    const d = toLeadDto(r, nowMs, base);
    out.push([
      d.contactName,
      d.clientName,
      d.stage ? labels[d.stage] : 'Unmapped',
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

// ── Meta billing alerts (admin + team) ───────────────────────────────────────
const toAlertDto = (a: BillingAlert): BillingAlertDto => ({
  clientId: a.clientId, clientName: a.clientName, kind: a.kind, severity: a.severity, headline: a.headline,
  detail: a.detail, since: a.since, checkedAt: a.checkedAt, checkError: a.checkError,
});

export function getAlerts(actor: TrackerActor | null, nowMs: number = Date.now(), side?: Side): AlertsResponse {
  assertView(actor);
  const summary = billingMonitorSummary(side);
  return {
    viewer: { level: actor.level },
    asOf: iso(nowMs),
    alerts: listBillingAlerts(side).map(toAlertDto),
    monitored: summary.monitored,
    lastCheckedAt: summary.lastCheckedAt,
  };
}

// "Re-check now" — after a client fixes their card, nobody should have to wait
// for the next 30-minute pass to see the flag clear. At most one pass a minute.
const RECHECK_COOLDOWN_MS = 60_000;

export async function recheckAlerts(actor: TrackerActor | null, deps: BillingDeps = defaultBillingDeps, side?: Side): Promise<AlertsResponse> {
  assertView(actor);
  const rt = billingRuntime();
  const recent = rt.lastPassAt !== null && deps.now() - rt.lastPassAt < RECHECK_COOLDOWN_MS;
  if (!rt.running && !recent) await runBillingPass(deps);
  return getAlerts(actor, deps.now(), side);
}

// ── Set up every client in one go (admin) ───────────────────────────────────
// The stage mapping is per client, but the clients share one pipeline template,
// so "confirm the same ten stages seventeen times" is the wrong shape of work.
// This applies each client's SUGGESTIONS (the stage ids it already confirmed at
// onboarding, then the stage names) to whatever is still unmapped — and only
// that: a stage an admin has already mapped is never touched, and a stage with
// no suggestion is left for a person. previewSetup shows exactly what would
// happen; nothing is applied until runSetup is called.

function setupCandidates(side?: Side): { id: number; name: string; stages: ReturnType<typeof repo.listStageMap> }[] {
  const names = new Map(repo.listClientRefs(side).map((c) => [c.id, c.name]));
  return repo.listSyncCohortIds(side).map((id) => ({
    id,
    name: names.get(id) ?? `Client #${id}`,
    stages: repo.listStageMap(id).filter((st) => st.active),
  }));
}

export function previewSetup(actor: TrackerActor | null, side?: Side): SetupPreview {
  assertAdmin(actor);
  const groups = new Map<string, SetupGroup>();
  const noStagesYet: { id: number; name: string }[] = [];
  let clientsToSetUp = 0, stagesToMap = 0, stagesNeedingChoice = 0;

  for (const c of setupCandidates(side)) {
    if (c.stages.length === 0) { noStagesYet.push({ id: c.id, name: c.name }); continue; }
    const unmapped = c.stages.filter((st) => st.canonicalStage === null);
    if (unmapped.length === 0) continue;

    const willMap = unmapped.filter((st) => st.suggestedStage).map((st) => ({ stage: st.name, as: stageLabelsFor(side)[st.suggestedStage as StageKey] }));
    const needsChoice = unmapped.filter((st) => !st.suggestedStage).map((st) => st.name);
    clientsToSetUp++;
    stagesToMap += willMap.length;
    stagesNeedingChoice += needsChoice.length;

    const key = JSON.stringify([willMap, needsChoice]);
    const g = groups.get(key);
    if (g) g.clients.push({ id: c.id, name: c.name });
    else groups.set(key, { clients: [{ id: c.id, name: c.name }], willMap, needsChoice });
  }

  return {
    groups: [...groups.values()].sort((a, b) => b.clients.length - a.clients.length),
    clientsToSetUp, stagesToMap, stagesNeedingChoice, noStagesYet,
  };
}

export async function runSetup(actor: TrackerActor | null, nowMs: number = Date.now(), deps?: GhlSourceDeps, side?: Side): Promise<SetupResult> {
  assertAdmin(actor);
  const nowIso = iso(nowMs);
  const out: SetupResult = { mapped: [], needsChoice: [], errors: [], syncStarted: false };

  // Clients with no stage list yet need it fetched first (a read from GHL).
  const candidates = setupCandidates(side);
  await mapLimit(candidates, 3, async (c) => {
    if (c.stages.length > 0) return;
    try {
      await refreshClientStages(c.id, deps);
    } catch (e) {
      out.errors.push({ clientId: c.id, clientName: c.name, error: sanitizeError(e) });
    }
  });

  for (const c of setupCandidates(side)) {
    if (out.errors.some((e) => e.clientId === c.id)) continue;
    const unmapped = c.stages.filter((st) => st.canonicalStage === null);
    const assignments = unmapped
      .filter((st) => st.suggestedStage)
      .map((st) => ({ ghlStageId: st.ghlStageId, canonicalStage: st.suggestedStage as StageKey }));

    try {
      if (assignments.length > 0) {
        repo.inTransaction(() => {
          repo.setMapping(c.id, assignments, actor.email, nowIso);
          rederiveClient(c.id, nowIso);
        });
        out.mapped.push({ clientId: c.id, clientName: c.name, stages: assignments.length });
      }
      const rest = unmapped.filter((st) => !st.suggestedStage).map((st) => st.name);
      if (rest.length > 0) out.needsChoice.push({ clientId: c.id, clientName: c.name, stages: rest });
    } catch (e) {
      out.errors.push({ clientId: c.id, clientName: c.name, error: sanitizeError(e) });
    }
  }

  // Now that the stages mean something, pull everyone's leads.
  out.syncStarted = startBackgroundCycle('ui', deps);
  return out;
}
