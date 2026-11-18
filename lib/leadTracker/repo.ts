// The ONLY module (besides lib/db.ts's schema) that contains SQL against the
// tracker_* tables. It is deliberately dumb: no sessions, no roles. Access
// control lives one layer up in store.ts, and a static test fails if any other
// file mentions these tables or if a route/page imports this module directly.
//
// Never SELECT * from `clients` here — that row carries API keys and tokens.

import { getDb } from '@/lib/db';
import type { Side } from '@/lib/side';
import { StageKey, STAGE_KEYS } from './stages';
import {
  DEFAULT_SETTINGS, TrackerSettings, SettingsPatch, applySettingsPatch, normalizeStandards,
} from './settings';

// ── Types ────────────────────────────────────────────────────────────────────
export interface ClientRef {
  id: number;
  name: string;
  clientStatus: string;
  onboardStatus: string;
  dateLaunched: string | null;
  ghlLocationId: string | null;
  ghlPipelineId: string | null;
}

// Credentials + onboarding stage ids for the sync. The key never leaves the
// server-side sync path; nothing in store.ts returns this type.
export interface SyncClient extends ClientRef {
  // Which side of Client Success the client is on — decides the stage-name vocabulary used for suggestions
  vertical: Side;
  ghlApiKey: string | null;
  stageLeads: string | null;
  stageContacted: string | null;
  stageUnqualified: string | null;
  stagePhone: string | null;
  stageInhome: string | null;
}

export type SyncStatus = 'never' | 'running' | 'ok' | 'error';

export interface ClientState {
  clientId: number;
  ghlLocationId: string | null;
  ghlPipelineId: string | null;
  scopeSince: string | null;
  firstSyncAt: string | null;
  lastAttemptAt: string | null;
  lastSyncAt: string | null;
  syncStatus: SyncStatus;
  syncError: string | null;
  syncWarning: string | null;
  stagesFetchedAt: string | null;
}

export interface StageMapRow {
  ghlStageId: string;
  name: string;
  position: number | null;
  canonicalStage: StageKey | null;
  suggestedStage: StageKey | null;
  confirmedAt: string | null;
  confirmedBy: string | null;
  active: boolean;
}

export interface LeadRow {
  id: number;
  clientId: number;
  ghlOpportunityId: string;
  ghlContactId: string | null;
  contactName: string;
  source: string | null;
  ghlStageId: string | null;
  ghlStageName: string | null;
  ghlStatus: string | null;
  ghlStageChangedAt: string | null;
  currentStage: StageKey | null;
  createdAt: string;
  stageChangedAt: string;
  appointmentAt: string | null;
  appointmentCheckedAt: string | null;
  reachedOrder: number;
  callbackDueAt: string | null;
  firstSeenAt: string;
  missedSyncs: number;
  removedAt: string | null;
  updatedAt: string;
}

export interface EventRow {
  id: number;
  leadId: number;
  fromStage: StageKey | null;
  toStage: StageKey;
  fromGhlStageId: string | null;
  toGhlStageId: string | null;
  occurredAt: string;
  detectedAt: string;
}

export interface NewEvent {
  leadId: number;
  fromStage: StageKey | null;
  toStage: StageKey;
  fromGhlStageId: string | null;
  toGhlStageId: string | null;
  occurredAt: string;
  detectedAt: string;
}

export interface RunRow {
  id: number;
  clientId: number;
  trigger: string;
  startedAt: string;
  finishedAt: string | null;
  status: 'running' | 'ok' | 'error';
  fetched: number;
  created: number;
  updated: number;
  stageChanges: number;
  warning: string | null;
  error: string | null;
}

// ── Row mappers ──────────────────────────────────────────────────────────────
// better-sqlite3 returns untyped rows; each is mapped to a typed shape just below.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Raw = Record<string, any>;

const toLead = (r: Raw): LeadRow => ({
  id: r.id,
  clientId: r.client_id,
  ghlOpportunityId: r.ghl_opportunity_id,
  ghlContactId: r.ghl_contact_id,
  contactName: r.contact_name,
  source: r.source,
  ghlStageId: r.ghl_stage_id,
  ghlStageName: r.ghl_stage_name,
  ghlStatus: r.ghl_status,
  ghlStageChangedAt: r.ghl_stage_changed_at,
  currentStage: r.current_stage,
  createdAt: r.created_at,
  stageChangedAt: r.stage_changed_at,
  appointmentAt: r.appointment_at,
  appointmentCheckedAt: r.appointment_checked_at,
  reachedOrder: r.reached_order,
  callbackDueAt: r.callback_due_at,
  firstSeenAt: r.first_seen_at,
  missedSyncs: r.missed_syncs,
  removedAt: r.removed_at,
  updatedAt: r.updated_at,
});

const toState = (r: Raw): ClientState => ({
  clientId: r.client_id,
  ghlLocationId: r.ghl_location_id,
  ghlPipelineId: r.ghl_pipeline_id,
  scopeSince: r.scope_since,
  firstSyncAt: r.first_sync_at,
  lastAttemptAt: r.last_attempt_at,
  lastSyncAt: r.last_sync_at,
  syncStatus: r.sync_status,
  syncError: r.sync_error,
  syncWarning: r.sync_warning,
  stagesFetchedAt: r.stages_fetched_at,
});

const toStageMap = (r: Raw): StageMapRow => ({
  ghlStageId: r.ghl_stage_id,
  name: r.ghl_stage_name,
  position: r.position,
  canonicalStage: r.canonical_stage,
  suggestedStage: r.suggested_stage,
  confirmedAt: r.confirmed_at,
  confirmedBy: r.confirmed_by,
  active: r.active === 1,
});

const toEvent = (r: Raw): EventRow => ({
  id: r.id,
  leadId: r.lead_id,
  fromStage: r.from_stage,
  toStage: r.to_stage,
  fromGhlStageId: r.from_ghl_stage_id,
  toGhlStageId: r.to_ghl_stage_id,
  occurredAt: r.occurred_at,
  detectedAt: r.detected_at,
});

const LEAD_COLS =
  'l.id, l.client_id, l.ghl_opportunity_id, l.ghl_contact_id, l.contact_name, l.source, l.ghl_stage_id, ' +
  'l.ghl_stage_name, l.ghl_status, l.ghl_stage_changed_at, l.current_stage, l.created_at, l.stage_changed_at, ' +
  'l.appointment_at, l.appointment_checked_at, l.reached_order, l.callback_due_at, l.first_seen_at, ' +
  'l.missed_syncs, l.removed_at, l.updated_at';

const STATE_COLS =
  'client_id, ghl_location_id, ghl_pipeline_id, scope_since, first_sync_at, last_attempt_at, last_sync_at, ' +
  'sync_status, sync_error, sync_warning, stages_fetched_at';

const CLIENT_REF_COLS = 'id, name, client_status, onboard_status, date_launched, ghl_location_id, ghl_pipeline_id';

const toClientRef = (r: Raw): ClientRef => ({
  id: r.id,
  name: r.name,
  clientStatus: r.client_status ?? 'Active',
  onboardStatus: r.onboard_status ?? 'active',
  dateLaunched: r.date_launched ?? null,
  ghlLocationId: r.ghl_location_id ?? null,
  ghlPipelineId: r.ghl_pipeline_id ?? null,
});

export function inTransaction<T>(fn: () => T): T {
  return getDb().transaction(fn)();
}

// ── Clients ──────────────────────────────────────────────────────────────────
// side: only that side's clients (AV or ALF — see lib/side.ts); omitted = everyone.
export function listClientRefs(side?: Side): ClientRef[] {
  return (getDb()
    .prepare(`SELECT ${CLIENT_REF_COLS} FROM clients WHERE onboard_status != 'pending'${side ? ' AND vertical = ?' : ''} ORDER BY name COLLATE NOCASE`)
    .all(...(side ? [side] : [])) as Raw[]).map(toClientRef);
}

export function getClientRef(clientId: number): ClientRef | null {
  const r = getDb().prepare(`SELECT ${CLIENT_REF_COLS} FROM clients WHERE id = ?`).get(clientId) as Raw | undefined;
  return r ? toClientRef(r) : null;
}

// Clients the timer syncs: real customers, not churned.
export function listSyncCohortIds(side?: Side): number[] {
  return (getDb()
    .prepare(`SELECT id FROM clients WHERE onboard_status != 'pending' AND client_status != 'Churned'${side ? ' AND vertical = ?' : ''} ORDER BY id`)
    .all(...(side ? [side] : [])) as Raw[]).map((r) => r.id);
}

export function getSyncClient(clientId: number): SyncClient | null {
  const r = getDb().prepare(
    `SELECT ${CLIENT_REF_COLS}, vertical, ghl_api_key, stage_leads, stage_contacted, stage_unqualified, stage_phone, stage_inhome
     FROM clients WHERE id = ?`,
  ).get(clientId) as Raw | undefined;
  if (!r) return null;
  return {
    ...toClientRef(r),
    vertical: r.vertical === 'alf' ? 'alf' : 'av',
    ghlApiKey: r.ghl_api_key ?? null,
    stageLeads: r.stage_leads ?? null,
    stageContacted: r.stage_contacted ?? null,
    stageUnqualified: r.stage_unqualified ?? null,
    stagePhone: r.stage_phone ?? null,
    stageInhome: r.stage_inhome ?? null,
  };
}

export function getAgencyGhlKey(): string {
  return ((getDb().prepare(`SELECT value FROM settings WHERE key = 'ghl_agency_key'`).get() as Raw | undefined)?.value as string) ?? '';
}

// ── Per-client sync state ────────────────────────────────────────────────────
export function getClientState(clientId: number): ClientState | null {
  const r = getDb().prepare(`SELECT ${STATE_COLS} FROM tracker_client_state WHERE client_id = ?`).get(clientId) as Raw | undefined;
  return r ? toState(r) : null;
}

export function listClientStates(): Map<number, ClientState> {
  const out = new Map<number, ClientState>();
  for (const r of getDb().prepare(`SELECT ${STATE_COLS} FROM tracker_client_state`).all() as Raw[]) out.set(r.client_id, toState(r));
  return out;
}

export function ensureClientState(clientId: number): ClientState {
  getDb().prepare('INSERT OR IGNORE INTO tracker_client_state (client_id) VALUES (?)').run(clientId);
  return getClientState(clientId)!;
}

export function markAttempt(clientId: number, nowIso: string): void {
  ensureClientState(clientId);
  getDb().prepare(`UPDATE tracker_client_state SET sync_status = 'running', last_attempt_at = ? WHERE client_id = ?`).run(nowIso, clientId);
}

export function markSyncOk(
  clientId: number,
  v: { nowIso: string; warning: string | null; location: string; pipeline: string; scopeSince: string; firstSyncAt: string },
): void {
  getDb().prepare(
    `UPDATE tracker_client_state SET sync_status = 'ok', sync_error = NULL, sync_warning = ?, last_sync_at = ?,
       last_attempt_at = ?, ghl_location_id = ?, ghl_pipeline_id = ?, scope_since = ?, first_sync_at = ?, stages_fetched_at = ?
     WHERE client_id = ?`,
  ).run(v.warning, v.nowIso, v.nowIso, v.location, v.pipeline, v.scopeSince, v.firstSyncAt, v.nowIso, clientId);
}

export function markSyncError(clientId: number, nowIso: string, error: string): void {
  ensureClientState(clientId);
  getDb().prepare(
    `UPDATE tracker_client_state SET sync_status = 'error', sync_error = ?, last_attempt_at = ? WHERE client_id = ?`,
  ).run(error, nowIso, clientId);
}

export function touchStagesFetched(clientId: number, nowIso: string): void {
  ensureClientState(clientId);
  getDb().prepare('UPDATE tracker_client_state SET stages_fetched_at = ? WHERE client_id = ?').run(nowIso, clientId);
}

// The client was re-pointed at a different GHL location/pipeline: the old
// mirror describes something else, so it is discarded (events cascade).
export function resetClientMirror(clientId: number): void {
  const db = getDb();
  db.prepare('DELETE FROM tracker_leads WHERE client_id = ?').run(clientId);
  db.prepare('DELETE FROM tracker_stage_map WHERE client_id = ?').run(clientId);
  db.prepare(
    `UPDATE tracker_client_state SET scope_since = NULL, first_sync_at = NULL, last_sync_at = NULL,
       stages_fetched_at = NULL, sync_status = 'never', sync_error = NULL, sync_warning = NULL WHERE client_id = ?`,
  ).run(clientId);
}

// ── Sync runs ────────────────────────────────────────────────────────────────
export function startRun(clientId: number, trigger: string, nowIso: string): number {
  return Number(getDb().prepare(
    `INSERT INTO tracker_sync_runs (client_id, trigger, started_at, status) VALUES (?, ?, ?, 'running')`,
  ).run(clientId, trigger, nowIso).lastInsertRowid);
}

export function finishRun(
  runId: number,
  v: { nowIso: string; status: 'ok' | 'error'; fetched: number; created: number; updated: number; stageChanges: number; warning: string | null; error: string | null },
): void {
  getDb().prepare(
    `UPDATE tracker_sync_runs SET finished_at = ?, status = ?, fetched = ?, created = ?, updated = ?,
       stage_changes = ?, warning = ?, error = ? WHERE id = ?`,
  ).run(v.nowIso, v.status, v.fetched, v.created, v.updated, v.stageChanges, v.warning, v.error, runId);
}

export function getRun(runId: number): RunRow | null {
  const r = getDb().prepare(
    `SELECT id, client_id, trigger, started_at, finished_at, status, fetched, created, updated, stage_changes, warning, error
     FROM tracker_sync_runs WHERE id = ?`,
  ).get(runId) as Raw | undefined;
  return r ? {
    id: r.id, clientId: r.client_id, trigger: r.trigger, startedAt: r.started_at, finishedAt: r.finished_at,
    status: r.status, fetched: r.fetched, created: r.created, updated: r.updated, stageChanges: r.stage_changes,
    warning: r.warning, error: r.error,
  } : null;
}

export function pruneRuns(beforeIso: string): void {
  getDb().prepare(`DELETE FROM tracker_sync_runs WHERE started_at < ?`).run(beforeIso);
}

// A crash or restart mid-sync leaves rows 'running' forever; settle them.
export function interruptStaleRuns(nowIso: string): void {
  const db = getDb();
  db.prepare(`UPDATE tracker_sync_runs SET status = 'error', finished_at = ?, error = 'Interrupted by a restart' WHERE status = 'running'`).run(nowIso);
  db.prepare(`UPDATE tracker_client_state SET sync_status = 'error', sync_error = 'Interrupted by a restart' WHERE sync_status = 'running'`).run();
}

// ── Settings ─────────────────────────────────────────────────────────────────
export function loadSettings(): TrackerSettings {
  const r = getDb().prepare(
    `SELECT no_recent_leads_days, leads_waiting_minutes, results_missing_days, target_contact_pct, target_booking_pct,
            target_show_pct, min_sample, standards_json, timezone, ghl_app_base_url
     FROM tracker_settings WHERE id = 1`,
  ).get() as Raw | undefined;
  if (!r) return DEFAULT_SETTINGS;
  let standards: unknown = null;
  try { standards = r.standards_json ? JSON.parse(r.standards_json) : null; } catch { /* fall back to defaults */ }
  return {
    noRecentLeadsDays: r.no_recent_leads_days ?? DEFAULT_SETTINGS.noRecentLeadsDays,
    leadsWaitingMinutes: r.leads_waiting_minutes ?? DEFAULT_SETTINGS.leadsWaitingMinutes,
    resultsMissingDays: r.results_missing_days ?? DEFAULT_SETTINGS.resultsMissingDays,
    targetContactPct: r.target_contact_pct ?? DEFAULT_SETTINGS.targetContactPct,
    targetBookingPct: r.target_booking_pct ?? DEFAULT_SETTINGS.targetBookingPct,
    targetShowPct: r.target_show_pct ?? DEFAULT_SETTINGS.targetShowPct,
    minSample: r.min_sample ?? DEFAULT_SETTINGS.minSample,
    standards: normalizeStandards(standards),
    timezone: r.timezone ?? DEFAULT_SETTINGS.timezone,
    ghlAppBaseUrl: r.ghl_app_base_url ?? DEFAULT_SETTINGS.ghlAppBaseUrl,
  };
}

export function saveSettings(patch: SettingsPatch, byEmail: string | null, nowIso: string): TrackerSettings {
  const next = applySettingsPatch(loadSettings(), patch);
  getDb().prepare(
    `INSERT INTO tracker_settings (id, no_recent_leads_days, leads_waiting_minutes, results_missing_days,
       target_contact_pct, target_booking_pct, target_show_pct, min_sample, standards_json, timezone,
       ghl_app_base_url, updated_at, updated_by)
     VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       no_recent_leads_days = excluded.no_recent_leads_days,
       leads_waiting_minutes = excluded.leads_waiting_minutes,
       results_missing_days = excluded.results_missing_days,
       target_contact_pct = excluded.target_contact_pct,
       target_booking_pct = excluded.target_booking_pct,
       target_show_pct = excluded.target_show_pct,
       min_sample = excluded.min_sample,
       standards_json = excluded.standards_json,
       timezone = excluded.timezone,
       ghl_app_base_url = excluded.ghl_app_base_url,
       updated_at = excluded.updated_at,
       updated_by = excluded.updated_by`,
  ).run(
    next.noRecentLeadsDays, next.leadsWaitingMinutes, next.resultsMissingDays,
    next.targetContactPct, next.targetBookingPct, next.targetShowPct, next.minSample,
    JSON.stringify(next.standards), next.timezone, next.ghlAppBaseUrl, nowIso, byEmail,
  );
  return next;
}

// ── Stage map ────────────────────────────────────────────────────────────────
export function listStageMap(clientId: number): StageMapRow[] {
  return (getDb().prepare(
    `SELECT ghl_stage_id, ghl_stage_name, position, canonical_stage, suggested_stage, confirmed_at, confirmed_by, active
     FROM tracker_stage_map WHERE client_id = ? ORDER BY active DESC, position, ghl_stage_name`,
  ).all(clientId) as Raw[]).map(toStageMap);
}

// ghl stage id → confirmed canonical stage (inactive stages included, so
// history through a since-removed stage still resolves).
export function mappingFor(clientId: number): Map<string, StageKey | null> {
  const out = new Map<string, StageKey | null>();
  for (const r of getDb().prepare('SELECT ghl_stage_id, canonical_stage FROM tracker_stage_map WHERE client_id = ?').all(clientId) as Raw[]) {
    out.set(r.ghl_stage_id, r.canonical_stage ?? null);
  }
  return out;
}

// Reconcile the stored stage list with what GHL just returned. New stages arrive
// unmapped (with a suggestion); a stage still unmapped gets its suggestion
// refreshed; a confirmed mapping is never touched; a stage GHL no longer lists
// is kept (inactive) so historical events keep resolving.
export function upsertStages(
  clientId: number,
  stages: { id: string; name: string; position: number }[],
  suggestions: ReadonlyMap<string, StageKey | null>,
): void {
  const db = getDb();
  const upsert = db.prepare(
    `INSERT INTO tracker_stage_map (client_id, ghl_stage_id, ghl_stage_name, position, suggested_stage, active)
     VALUES (?, ?, ?, ?, ?, 1)
     ON CONFLICT(client_id, ghl_stage_id) DO UPDATE SET
       ghl_stage_name = excluded.ghl_stage_name,
       position = excluded.position,
       active = 1,
       suggested_stage = CASE WHEN tracker_stage_map.canonical_stage IS NULL THEN excluded.suggested_stage ELSE tracker_stage_map.suggested_stage END`,
  );
  for (const s of stages) upsert.run(clientId, s.id, s.name, s.position, suggestions.get(s.id) ?? null);

  const ids = stages.map((s) => s.id);
  if (ids.length > 0) {
    db.prepare(
      `UPDATE tracker_stage_map SET active = 0 WHERE client_id = ? AND active = 1 AND ghl_stage_id NOT IN (${ids.map(() => '?').join(',')})`,
    ).run(clientId, ...ids);
  }
}

export function setMapping(
  clientId: number,
  assignments: { ghlStageId: string; canonicalStage: StageKey }[],
  byEmail: string | null,
  nowIso: string,
): number {
  const stmt = getDb().prepare(
    `UPDATE tracker_stage_map SET canonical_stage = ?, confirmed_at = ?, confirmed_by = ?
     WHERE client_id = ? AND ghl_stage_id = ?`,
  );
  let changed = 0;
  for (const a of assignments) changed += stmt.run(a.canonicalStage, nowIso, byEmail, clientId, a.ghlStageId).changes;
  return changed;
}

export function countUnmappedActive(clientId: number): { total: number; unmapped: number } {
  const r = getDb().prepare(
    `SELECT COUNT(*) AS total, SUM(CASE WHEN canonical_stage IS NULL THEN 1 ELSE 0 END) AS unmapped
     FROM tracker_stage_map WHERE client_id = ? AND active = 1`,
  ).get(clientId) as Raw;
  return { total: r.total ?? 0, unmapped: r.unmapped ?? 0 };
}

export interface MappingSummary {
  total: number;
  unmapped: number;
  // In pipeline order — what the "Needs mapping" flag names.
  unmappedNames: string[];
}

export function mappingSummaryByClient(): Map<number, MappingSummary> {
  const out = new Map<number, MappingSummary>();
  for (const r of getDb().prepare(
    `SELECT client_id, ghl_stage_name, canonical_stage FROM tracker_stage_map
     WHERE active = 1 ORDER BY client_id, position, ghl_stage_name`,
  ).all() as Raw[]) {
    let e = out.get(r.client_id);
    if (!e) { e = { total: 0, unmapped: 0, unmappedNames: [] }; out.set(r.client_id, e); }
    e.total++;
    if (r.canonical_stage === null) {
      e.unmapped++;
      e.unmappedNames.push(r.ghl_stage_name);
    }
  }
  return out;
}

// Other clients whose active stage list has exactly these ids+names — the
// candidates for "copy this mapping".
export function clientsWithIdenticalStages(clientId: number): number[] {
  const own = listStageMap(clientId).filter((s) => s.active);
  if (own.length === 0) return [];
  const sig = (rows: { name: string }[]) => rows.map((r) => r.name.trim().toLowerCase()).sort().join('\u0001');
  const want = sig(own);
  const out: number[] = [];
  for (const c of listClientRefs()) {
    if (c.id === clientId) continue;
    const theirs = listStageMap(c.id).filter((s) => s.active);
    if (theirs.length === own.length && sig(theirs) === want) out.push(c.id);
  }
  return out;
}

// ── Leads ────────────────────────────────────────────────────────────────────
export function leadsByOpportunity(clientId: number): Map<string, LeadRow> {
  const out = new Map<string, LeadRow>();
  for (const r of getDb().prepare(`SELECT ${LEAD_COLS} FROM tracker_leads l WHERE l.client_id = ?`).all(clientId) as Raw[]) {
    const l = toLead(r);
    out.set(l.ghlOpportunityId, l);
  }
  return out;
}

export function allLeadsForClient(clientId: number): LeadRow[] {
  return (getDb().prepare(`SELECT ${LEAD_COLS} FROM tracker_leads l WHERE l.client_id = ?`).all(clientId) as Raw[]).map(toLead);
}

export type NewLead = Omit<LeadRow, 'id'>;

export function insertLead(l: NewLead): number {
  return Number(getDb().prepare(
    `INSERT INTO tracker_leads (client_id, ghl_opportunity_id, ghl_contact_id, contact_name, source, ghl_stage_id,
       ghl_stage_name, ghl_status, ghl_stage_changed_at, current_stage, created_at, stage_changed_at, appointment_at,
       appointment_checked_at, reached_order, callback_due_at, first_seen_at, missed_syncs, removed_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    l.clientId, l.ghlOpportunityId, l.ghlContactId, l.contactName, l.source, l.ghlStageId, l.ghlStageName,
    l.ghlStatus, l.ghlStageChangedAt, l.currentStage, l.createdAt, l.stageChangedAt, l.appointmentAt,
    l.appointmentCheckedAt, l.reachedOrder, l.callbackDueAt, l.firstSeenAt, l.missedSyncs, l.removedAt, l.updatedAt,
  ).lastInsertRowid);
}

// Only these columns may be changed after insert.
const UPDATABLE: Record<string, string> = {
  ghlContactId: 'ghl_contact_id',
  contactName: 'contact_name',
  source: 'source',
  ghlStageId: 'ghl_stage_id',
  ghlStageName: 'ghl_stage_name',
  ghlStatus: 'ghl_status',
  ghlStageChangedAt: 'ghl_stage_changed_at',
  currentStage: 'current_stage',
  stageChangedAt: 'stage_changed_at',
  appointmentAt: 'appointment_at',
  appointmentCheckedAt: 'appointment_checked_at',
  reachedOrder: 'reached_order',
  callbackDueAt: 'callback_due_at',
  missedSyncs: 'missed_syncs',
  removedAt: 'removed_at',
};

export function updateLead(id: number, patch: Partial<Record<keyof typeof UPDATABLE, string | number | null>>, nowIso: string): void {
  const sets: string[] = [];
  const params: (string | number | null)[] = [];
  for (const [k, v] of Object.entries(patch)) {
    const col = UPDATABLE[k];
    if (!col) throw new Error(`Not an updatable lead field: ${k}`);
    sets.push(`${col} = ?`);
    params.push(v === undefined ? null : v);
  }
  if (sets.length === 0) return;
  sets.push('updated_at = ?');
  params.push(nowIso, id);
  getDb().prepare(`UPDATE tracker_leads SET ${sets.join(', ')} WHERE id = ?`).run(...params);
}

export function insertEvent(e: NewEvent): void {
  getDb().prepare(
    `INSERT INTO tracker_lead_events (lead_id, from_stage, to_stage, from_ghl_stage_id, to_ghl_stage_id, occurred_at, detected_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(e.leadId, e.fromStage, e.toStage, e.fromGhlStageId, e.toGhlStageId, e.occurredAt, e.detectedAt);
}

export function eventsByLead(clientId: number): Map<number, EventRow[]> {
  const out = new Map<number, EventRow[]>();
  for (const r of getDb().prepare(
    `SELECT e.id, e.lead_id, e.from_stage, e.to_stage, e.from_ghl_stage_id, e.to_ghl_stage_id, e.occurred_at, e.detected_at
     FROM tracker_lead_events e JOIN tracker_leads l ON l.id = e.lead_id
     WHERE l.client_id = ? ORDER BY e.occurred_at, e.id`,
  ).all(clientId) as Raw[]) {
    const ev = toEvent(r);
    const list = out.get(ev.leadId);
    if (list) list.push(ev); else out.set(ev.leadId, [ev]);
  }
  return out;
}

export function eventsForLead(leadId: number): EventRow[] {
  return (getDb().prepare(
    `SELECT id, lead_id, from_stage, to_stage, from_ghl_stage_id, to_ghl_stage_id, occurred_at, detected_at
     FROM tracker_lead_events WHERE lead_id = ? ORDER BY occurred_at, id`,
  ).all(leadId) as Raw[]).map(toEvent);
}

export function countEvents(): number {
  return (getDb().prepare('SELECT COUNT(*) AS c FROM tracker_lead_events').get() as Raw).c;
}

// ── Queries for the UI ───────────────────────────────────────────────────────
export interface LeadQuery {
  clientId?: number;
  // Only this side's clients (AV or ALF).
  side?: Side;
  // A canonical stage, or 'unmapped'.
  stage?: StageKey | 'unmapped';
  // Exact source; the sentinel NO_SOURCE matches leads with none.
  source?: string;
  createdFrom?: string;
  createdTo?: string;
  q?: string;
  needsCall?: boolean;
}

export const NO_SOURCE = '__none__';

export const SORT_KEYS = ['created', 'stage', 'time_in_stage', 'name', 'client', 'appointment', 'source'] as const;
export type SortKey = (typeof SORT_KEYS)[number];

const SORT_SQL: Record<SortKey, string> = {
  created: 'l.created_at',
  stage: 'l.current_stage',
  time_in_stage: 'l.stage_changed_at',
  name: 'l.contact_name COLLATE NOCASE',
  client: 'c.name COLLATE NOCASE',
  appointment: 'l.appointment_at',
  source: 'l.source COLLATE NOCASE',
};

const FROM_LEADS =
  'FROM tracker_leads l JOIN clients c ON c.id = l.client_id LEFT JOIN tracker_client_state s ON s.client_id = l.client_id';

const OPEN = `(l.ghl_status IS NULL OR l.ghl_status = 'open')`;

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (m) => `\\${m}`);
}

// ONE place that turns a filter into SQL — the list, the stage summary and the
// CSV export all go through it, so they can't disagree about what "the
// filtered view" is.
export function buildWhere(
  q: LeadQuery,
  nowIso: string,
  opts: { ignoreStage?: boolean } = {},
): { where: string; params: (string | number)[] } {
  const parts: string[] = ['l.removed_at IS NULL'];
  const params: (string | number)[] = [];

  if (q.clientId !== undefined) { parts.push('l.client_id = ?'); params.push(q.clientId); }
  if (q.side !== undefined) { parts.push('c.vertical = ?'); params.push(q.side); }
  if (!opts.ignoreStage && q.stage !== undefined) {
    if (q.stage === 'unmapped') parts.push('l.current_stage IS NULL');
    else { parts.push('l.current_stage = ?'); params.push(q.stage); }
  }
  if (q.source !== undefined) {
    if (q.source === NO_SOURCE) parts.push('l.source IS NULL');
    else { parts.push('l.source = ?'); params.push(q.source); }
  }
  if (q.createdFrom) { parts.push('l.created_at >= ?'); params.push(q.createdFrom); }
  if (q.createdTo) { parts.push('l.created_at < ?'); params.push(q.createdTo); }
  if (q.q && q.q.trim()) {
    parts.push(`l.contact_name LIKE ? ESCAPE '\\'`);
    params.push(`%${escapeLike(q.q.trim())}%`);
  }
  if (q.needsCall) {
    // Past the call-back standard as of the client's last successful sync, and
    // still open in GHL (a won/lost lead needs no call).
    parts.push(`l.current_stage IS NOT NULL AND l.callback_due_at IS NOT NULL AND l.callback_due_at <= COALESCE(s.last_sync_at, ?) AND ${OPEN}`);
    params.push(nowIso);
  }
  return { where: parts.join(' AND '), params };
}

export interface LeadListRow extends LeadRow {
  clientName: string;
  clientLocationId: string | null;
  // Client's last successful sync — the reference time ages are judged against.
  clientLastSyncAt: string | null;
}

const LIST_COLS = `${LEAD_COLS}, c.name AS client_name, c.ghl_location_id AS client_location_id, s.last_sync_at AS client_last_sync_at`;

const toListRow = (r: Raw): LeadListRow => ({
  ...toLead(r),
  clientName: r.client_name,
  clientLocationId: r.client_location_id ?? null,
  clientLastSyncAt: r.client_last_sync_at ?? null,
});

const PRIORITY_CASE = (order: readonly StageKey[]) =>
  `CASE l.current_stage ${order.map((st, i) => `WHEN '${st}' THEN ${i}`).join(' ')} ELSE ${order.length} END`;

export function countLeads(q: LeadQuery, nowIso: string): number {
  const { where, params } = buildWhere(q, nowIso);
  return (getDb().prepare(`SELECT COUNT(*) AS n ${FROM_LEADS} WHERE ${where}`).get(...params) as Raw).n;
}

export function listLeads(
  q: LeadQuery,
  nowIso: string,
  opts: { sort: SortKey; dir: 'asc' | 'desc'; limit?: number; offset?: number; priorityOrder: readonly StageKey[] },
): LeadListRow[] {
  const { where, params } = buildWhere(q, nowIso);
  let orderBy: string;
  if (q.needsCall) {
    // Priority stage first, then whoever has waited longest.
    orderBy = `${PRIORITY_CASE(opts.priorityOrder)} ASC, l.stage_changed_at ASC, l.id ASC`;
  } else {
    const col = SORT_SQL[opts.sort] ?? SORT_SQL.created;
    const dir = opts.dir === 'asc' ? 'ASC' : 'DESC';
    // The id tie-break keeps pages stable: a backfill creates thousands of rows
    // with identical timestamps, and without it rows can repeat or vanish
    // between pages.
    orderBy = `${col} ${dir}, l.id ${dir}`;
  }
  let sql = `SELECT ${LIST_COLS} ${FROM_LEADS} WHERE ${where} ORDER BY ${orderBy}`;
  const all: (string | number)[] = [...params];
  if (opts.limit !== undefined) {
    sql += ' LIMIT ? OFFSET ?';
    all.push(opts.limit, opts.offset ?? 0);
  }
  return (getDb().prepare(sql).all(...all) as Raw[]).map(toListRow);
}

// Counts per stage under every filter EXCEPT the stage itself — so the summary
// bar shows what each segment would give you if clicked.
export function stageSummary(q: LeadQuery, nowIso: string): Record<StageKey | 'unmapped', number> {
  const { where, params } = buildWhere(q, nowIso, { ignoreStage: true });
  const out = Object.fromEntries([...STAGE_KEYS, 'unmapped'].map((k) => [k, 0])) as Record<StageKey | 'unmapped', number>;
  for (const r of getDb().prepare(
    `SELECT l.current_stage AS st, COUNT(*) AS n ${FROM_LEADS} WHERE ${where} GROUP BY l.current_stage`,
  ).all(...params) as Raw[]) {
    out[(r.st ?? 'unmapped') as StageKey | 'unmapped'] = r.n;
  }
  return out;
}

export function distinctSources(clientId?: number, side?: Side): { sources: string[]; hasNone: boolean } {
  const rows = (clientId !== undefined
    ? getDb().prepare(`SELECT DISTINCT source FROM tracker_leads WHERE removed_at IS NULL AND client_id = ?`).all(clientId)
    : side
      ? getDb().prepare(
          `SELECT DISTINCT l.source AS source FROM tracker_leads l JOIN clients c ON c.id = l.client_id
           WHERE l.removed_at IS NULL AND c.vertical = ?`).all(side)
      : getDb().prepare(`SELECT DISTINCT source FROM tracker_leads WHERE removed_at IS NULL`).all()) as Raw[];
  const sources = rows.map((r) => r.source as string | null).filter((s): s is string => !!s).sort((a, b) => a.localeCompare(b));
  return { sources, hasNone: rows.some((r) => r.source === null) };
}

export function getLeadListRow(id: number): LeadListRow | null {
  const r = getDb().prepare(`SELECT ${LIST_COLS} ${FROM_LEADS} WHERE l.id = ? AND l.removed_at IS NULL`).get(id) as Raw | undefined;
  return r ? toListRow(r) : null;
}

// Overview inputs ─────────────────────────────────────────────────────────────
export interface WindowLead {
  clientId: number;
  currentStage: StageKey | null;
  reachedOrder: number;
  appointmentAt: string | null;
  createdAt: string;
}

export function leadsCreatedSince(sinceIso: string): WindowLead[] {
  return (getDb().prepare(
    `SELECT client_id, current_stage, reached_order, appointment_at, created_at
     FROM tracker_leads WHERE removed_at IS NULL AND created_at >= ?`,
  ).all(sinceIso) as Raw[]).map((r) => ({
    clientId: r.client_id, currentStage: r.current_stage, reachedOrder: r.reached_order,
    appointmentAt: r.appointment_at, createdAt: r.created_at,
  }));
}

export function recentLeadCounts(sinceIso: string): Map<number, number> {
  const out = new Map<number, number>();
  for (const r of getDb().prepare(
    `SELECT client_id, COUNT(*) AS n FROM tracker_leads WHERE removed_at IS NULL AND created_at >= ? GROUP BY client_id`,
  ).all(sinceIso) as Raw[]) out.set(r.client_id, r.n);
  return out;
}

// Open leads currently in a stage somebody is expected to act on (New: call
// them; Showed: report the result). Small sets, aggregated in JS against each
// client's own as-of time.
export function openLeadsInStages(stages: readonly StageKey[]): { clientId: number; stage: StageKey; stageChangedAt: string }[] {
  return (getDb().prepare(
    `SELECT client_id, current_stage, stage_changed_at FROM tracker_leads l
     WHERE removed_at IS NULL AND current_stage IN (${stages.map(() => '?').join(',')}) AND ${OPEN}`,
  ).all(...stages) as Raw[]).map((r) => ({ clientId: r.client_id, stage: r.current_stage, stageChangedAt: r.stage_changed_at }));
}

export function countByGhlStage(clientId: number): Map<string, number> {
  const out = new Map<string, number>();
  for (const r of getDb().prepare(
    `SELECT ghl_stage_id, COUNT(*) AS n FROM tracker_leads WHERE client_id = ? AND removed_at IS NULL GROUP BY ghl_stage_id`,
  ).all(clientId) as Raw[]) out.set(r.ghl_stage_id ?? '', r.n);
  return out;
}

export function leadCountsByStage(clientId: number): Map<string, number> {
  return countByGhlStage(clientId);
}

// Leads in appointment-bearing stages that need an appointment lookup: none
// yet, or a booked/rescheduled one not re-checked since `staleBeforeIso`.
export function leadsNeedingAppointment(clientId: number, staleBeforeIso: string, limit: number): LeadRow[] {
  return (getDb().prepare(
    `SELECT ${LEAD_COLS} FROM tracker_leads l
     WHERE l.client_id = ? AND l.removed_at IS NULL AND l.ghl_contact_id IS NOT NULL AND (
       (l.current_stage IN ('booked','rescheduled') AND (l.appointment_checked_at IS NULL OR l.appointment_checked_at < ?))
       OR (l.current_stage IN ('no_show','showed','deposit_paid','won','didnt_close') AND l.appointment_checked_at IS NULL)
     )
     ORDER BY (l.appointment_checked_at IS NULL) DESC, l.appointment_checked_at ASC, l.id ASC LIMIT ?`,
  ).all(clientId, staleBeforeIso, limit) as Raw[]).map(toLead);
}
