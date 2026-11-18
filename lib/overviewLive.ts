// The live GoHighLevel + Meta figures on each Client Success row.
//
// They used to be fetched from scratch on EVERY open of the page: two full passes
// through each client's pipeline (once for the stage counts, once for the lead
// counts), and the page showed nothing until the slowest client had answered.
// Now each client's figures are computed once, from ONE read of the pipeline, and
// kept (overview_live_cache). A request is served from what is kept:
//
//   • fresh (computed under FRESH_MS ago)  → used as is;
//   • older but usable                      → used at once, and brought up to date
//                                             behind the response (the page picks the
//                                             new numbers up a few seconds later);
//   • missing, from before the client's connection details were edited, or too old
//                                           → computed now, before answering — a
//                                             changed key shows its result straight away;
//   • ?refresh=1 (the Sync GHL button)      → everything computed now, caches skipped.
//
// What is kept is only what came from GoHighLevel/Meta. Everything from the database
// itself (status, notes, retainer…) is read fresh by the route on every request.

import { createHash } from 'node:crypto';
import { getDb } from './db';
import { describeMissingGhlConfig, readPipelineOpps, resolveApiKey, type PipelineOppsRead } from './ghl';
import { getLiveClientStats } from './clientStats';
import { getClientAdPerformance } from './adPerformance';
import { mapLimit } from './leadTracker/pool';
import type { Client } from '@/types';

export type OverviewClient = Client & { days_as_client: number; client_status: string };

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

// Everything the Client Success row takes from GoHighLevel / Meta.
export interface LiveParts {
  cached_leads: number;
  cached_inhome: number;
  total_ad_spend: number;
  // Where total_ad_spend came from ('meta' is live; the others are stand-ins)
  // and whether Meta is actually syncing — the fallback (manual/estimate) is
  // shown for any failure, so without these the UI can't tell a live number
  // from a stand-in (see lib/clientStats.ts).
  spend_source: 'meta' | 'manual' | 'estimate';
  has_meta_credentials: boolean;
  meta_connected: boolean;
  meta_error: string | null;
  // The figure is Meta's last real answer rather than a fresh one (a refresh failed),
  // and when that answer is from.
  meta_stale: boolean;
  meta_fetched_at: number | null;
  // Meta is answering fine and says $0 was spent since launch — ads paused, a billing
  // problem, or the wrong ad account. Without this the page quietly shows the
  // daily-budget estimate instead.
  meta_zero: boolean;
  // Set when the GHL pull failed — cached_leads/cached_inhome are then the last saved
  // counts, and last_lead_at is unknown rather than "never".
  ghl_error: string | null;
  best_ad_cpl: number | null;
  best_ad_name: string | null;
  last_lead_at: string | null;
  contact_pct: number | null;
  appointments: number;
  no_show: number;
  shows: number;
  show_pct: number | null;
  recent_cpl_3d: number | null;
  recent_cpl_7d: number | null;
  // Leads created in the last 7 days — the very count recent_cpl_7d divides spend by.
  // null = unknown (GoHighLevel isn't answering for this client), which is not the
  // same as "zero leads".
  recent_leads_7d: number | null;
}

export interface LiveResult {
  parts: LiveParts;
  asOf: number; // epoch ms the figures were computed
  refreshing: boolean; // newer figures are on their way (ask again shortly)
}

// ── Freshness ───────────────────────────────────────────────────────────────
const FRESH_MS = 2 * 60 * 1000;
// An answer that carries an error (GHL or Meta didn't reply) is worth another try soon.
const ERROR_FRESH_MS = 20 * 1000;
// Churned clients' numbers barely move; don't spend API calls keeping them current.
const CHURNED_FRESH_MS = 6 * 60 * 60 * 1000;
// Beyond this the kept figures are not shown — better to wait for real ones.
const MAX_STALE_MS = 24 * 60 * 60 * 1000;
// A client's refresh that didn't land isn't retried on every poll.
const MIN_RETRY_MS = 15 * 1000;
// Same ceiling the route always used: every client hitting Meta and GoHighLevel at
// once, on a cold cache, is the burst that trips rate limits.
const CONCURRENCY = 6;
// Bump when LiveParts changes shape, so old rows are recomputed instead of misread.
const SHAPE_VERSION = 1;

// ── Compute ─────────────────────────────────────────────────────────────────
function baseParts(c: OverviewClient): LiveParts {
  return {
    cached_leads: c.cached_leads,
    cached_inhome: c.cached_inhome,
    total_ad_spend: c.ad_spend || (c.daily_ad_spend * c.days_as_client),
    spend_source: c.ad_spend > 0 ? 'manual' : 'estimate',
    has_meta_credentials: !!(c.meta_access_token && c.meta_ad_account_id),
    meta_connected: false,
    meta_error: null,
    meta_stale: false,
    meta_fetched_at: null,
    meta_zero: false,
    ghl_error: null,
    best_ad_cpl: null,
    best_ad_name: null,
    last_lead_at: null,
    contact_pct: null,
    appointments: 0,
    no_show: 0,
    shows: 0,
    show_pct: null,
    recent_cpl_3d: null,
    recent_cpl_7d: null,
    recent_leads_7d: null,
  };
}

// Never throws: a failure becomes an error on the figures, the way the route has
// always reported them.
export async function computeLiveParts(c: OverviewClient, agencyKey: string, refresh: boolean): Promise<LiveParts> {
  const db = getDb();
  const parts = baseParts(c);

  // One read of the client's pipeline, shared by the two calls below — each needs the
  // same list (stage counts; lead counts and ad attribution). Same conditions they
  // each check before reading it.
  let opps: Promise<PipelineOppsRead> | undefined;
  if (!describeMissingGhlConfig(c)) {
    const apiKey = resolveApiKey(c.ghl_api_key, agencyKey);
    if (apiKey) {
      opps = readPipelineOpps(apiKey, c.ghl_location_id!, c.ghl_pipeline_id!);
      opps.catch(() => { /* each consumer reports it; this only keeps an early rejection from being "unhandled" */ });
    }
  }

  try {
    const live = await getLiveClientStats(c, agencyKey, { refresh, opps });
    if (live.leads !== c.cached_leads || live.inhome !== c.cached_inhome) {
      db.prepare('UPDATE clients SET cached_leads = ?, cached_inhome = ? WHERE id = ?').run(live.leads, live.inhome, c.id);
    }
    // Contact % = (contacted + any appointment) / total leads
    // live.phone is cumulative and already includes live.inhome (lib/ghl.ts) —
    // adding inhome here too would double-count anyone who reached it.
    const contactedOrAppt = live.contacted + live.phone;
    // When the GHL pull failed only the saved lead / in-home totals exist —
    // contacted and phone are 0 — so a percentage or appointment count built
    // from them would be wrong rather than merely stale. Leave them blank.
    const ghlDown = !!live.ghlError;
    // Shows = appointments minus whoever's currently sitting in a no-show
    // stage — an appointment counts as a show unless marked otherwise (see
    // lib/ghl.ts's stageIsNoShow). Both sides come from the same live pull,
    // so this can't disagree with the Appointments column next to it.
    const appointments = ghlDown ? 0 : live.phone;
    const shows = ghlDown ? 0 : Math.max(0, live.phone - live.noShow);
    Object.assign(parts, {
      cached_leads: live.leads, cached_inhome: live.inhome,
      total_ad_spend: live.totalAdSpend, meta_connected: live.metaConnected,
      spend_source: live.spendSource, has_meta_credentials: live.hasMetaCredentials, meta_error: live.metaError, ghl_error: live.ghlError,
      meta_stale: live.metaStale, meta_fetched_at: live.metaFetchedAt,
      meta_zero: live.metaZeroSpend && !!c.date_launched && c.date_launched <= new Date().toISOString().slice(0, 10),
      contact_pct: !ghlDown && live.leads > 0 ? (contactedOrAppt / live.leads) * 100 : null,
      // Appointments = anyone who ever reached a phone appointment (inhome
      // is a subset of phone now — see lib/ghl.ts)
      appointments,
      no_show: ghlDown ? 0 : live.noShow,
      shows,
      show_pct: !ghlDown && appointments > 0 ? (shows / appointments) * 100 : null,
    } satisfies Partial<LiveParts>);
  } catch (e) {
    // Unexpected (not a Meta/GHL API failure — those are handled inside
    // getLiveClientStats). Keep the fallback figures, but say so.
    console.error(`[overview] live stats failed for ${c.name} (client #${c.id}): ${errMsg(e)}`);
  }

  try {
    const perf = await getClientAdPerformance(c, agencyKey, { refresh, opps });
    parts.best_ad_cpl = perf.bestCpl;
    parts.best_ad_name = perf.bestAdName;
    parts.last_lead_at = perf.lastLeadAt;
    parts.recent_cpl_3d = perf.recent.find((r) => r.days === 3)?.cpl ?? null;
    parts.recent_cpl_7d = perf.recent.find((r) => r.days === 7)?.cpl ?? null;
    // Unknown, never a guessed 0, when either GoHighLevel read behind it fell short.
    parts.recent_leads_7d = parts.ghl_error || perf.leadsError ? null : (perf.recent.find((r) => r.days === 7)?.leads ?? null);
    // Either Meta call may be the one that trips (rate limits hit one and not
    // the other) — keep whichever reason there is.
    if (!parts.meta_error && perf.metaError) parts.meta_error = perf.metaError;
  } catch (e) {
    console.error(`[overview] ad performance failed for ${c.name} (client #${c.id}): ${errMsg(e)}`);
  }

  return parts;
}

// ── What is kept ────────────────────────────────────────────────────────────
interface Entry { parts: LiveParts; computedAt: number; fp: string }

// A hash of everything the figures are computed FROM. Edit a key, a pipeline, the
// stage mapping or the spend settings and the kept figures no longer describe the
// client, so they are recomputed before being shown. (Hashed, so the keys themselves
// are not copied into a second table.)
function fingerprint(c: OverviewClient, agencyKey: string): string {
  return createHash('sha1').update(JSON.stringify([
    agencyKey, c.ghl_api_key, c.ghl_location_id, c.ghl_pipeline_id,
    c.stage_leads, c.stage_contacted, c.stage_unqualified, c.stage_phone, c.stage_inhome,
    // Moving a client onto the ALF side changes how its appointments are counted. Left out for
    // AV on purpose: adding an element for everyone would change every AV client's hash and
    // throw away all their kept figures on the first load after this shipped.
    ...(c.vertical === 'alf' ? ['alf'] : []),
    c.meta_access_token, c.meta_ad_account_id,
    c.ad_spend, c.daily_ad_spend, c.start_date, c.date_launched,
  ])).digest('hex');
}

function readEntry(clientId: number): Entry | null {
  const row = getDb().prepare('SELECT config_fp, payload, computed_at FROM overview_live_cache WHERE client_id = ?')
    .get(clientId) as { config_fp: string; payload: string; computed_at: number } | undefined;
  if (!row) return null;
  try {
    const o = JSON.parse(row.payload);
    if (o?.v !== SHAPE_VERSION || !o.parts) return null;
    return { parts: o.parts as LiveParts, computedAt: row.computed_at, fp: row.config_fp };
  } catch {
    return null;
  }
}

function writeEntry(clientId: number, entry: Entry): void {
  getDb().prepare(`
    INSERT INTO overview_live_cache (client_id, config_fp, payload, computed_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(client_id) DO UPDATE SET config_fp = excluded.config_fp, payload = excluded.payload, computed_at = excluded.computed_at
  `).run(clientId, entry.fp, JSON.stringify({ v: SHAPE_VERSION, parts: entry.parts }), entry.computedAt);
}

const hasError = (p: LiveParts) => !!(p.ghl_error || p.meta_error);

function freshFor(c: OverviewClient, parts: LiveParts): number {
  if (c.client_status === 'Churned') return CHURNED_FRESH_MS;
  return hasError(parts) ? ERROR_FRESH_MS : FRESH_MS;
}

// ── In-flight work (shared across requests, and across module copies) ───────
interface Flight { promise: Promise<Entry>; refresh: boolean }
interface State {
  inflight: Map<number, Flight>; // computing right now
  pending: Set<number>; // queued or running as a background refresh
  lastAttempt: Map<number, number>;
}
const STATE_KEY = Symbol.for('merova.overviewLive');
const state = (): State => {
  const g = globalThis as typeof globalThis & { [STATE_KEY]?: State };
  return (g[STATE_KEY] ??= { inflight: new Map(), pending: new Set(), lastAttempt: new Map() });
};

// One computation per client at a time: a page load and a background refresh (or two
// admins) share it. A forced refresh doesn't settle for a normal run already under way
// — that one may have used Meta's cached answer — so it waits for it and then runs.
function recompute(c: OverviewClient, agencyKey: string, refresh: boolean): Promise<Entry> {
  const st = state();
  const current = st.inflight.get(c.id);
  if (current && (current.refresh || !refresh)) return current.promise;

  const earlier = current?.promise.catch(() => undefined);
  const promise: Promise<Entry> = (async () => {
    await earlier;
    const startedAt = Date.now();
    st.lastAttempt.set(c.id, startedAt);
    const parts = await computeLiveParts(c, agencyKey, refresh);
    const entry: Entry = { parts, computedAt: startedAt, fp: fingerprint(c, agencyKey) };
    try {
      writeEntry(c.id, entry);
    } catch (e) {
      console.error(`[overview] couldn't keep live figures for ${c.name} (client #${c.id}): ${errMsg(e)}`);
    }
    return entry;
  })().finally(() => {
    if (st.inflight.get(c.id)?.promise === promise) st.inflight.delete(c.id);
  });
  st.inflight.set(c.id, { promise, refresh });
  return promise;
}

// Biggest first: the pages read per client scale with its leads, so the slow ones
// should start first rather than last.
const biggestFirst = (list: OverviewClient[]) => [...list].sort((a, b) => (b.cached_leads ?? 0) - (a.cached_leads ?? 0));

function refreshBehindTheResponse(list: OverviewClient[], agencyKey: string): void {
  const st = state();
  const todo: OverviewClient[] = [];
  for (const c of list) {
    if (st.pending.has(c.id) || st.inflight.has(c.id)) continue;
    if (Date.now() - (st.lastAttempt.get(c.id) ?? 0) < MIN_RETRY_MS) continue;
    st.pending.add(c.id);
    todo.push(c);
  }
  if (!todo.length) return;
  void mapLimit(biggestFirst(todo), CONCURRENCY, async (c) => {
    try {
      await recompute(c, agencyKey, false);
    } catch (e) {
      console.error(`[overview] background refresh failed for ${c.name} (client #${c.id}): ${errMsg(e)}`);
    } finally {
      st.pending.delete(c.id);
    }
  });
}

// ── Entry point ─────────────────────────────────────────────────────────────
export async function liveForClients(
  clients: OverviewClient[],
  agencyKey: string,
  opts: { refresh?: boolean } = {},
): Promise<Map<number, LiveResult>> {
  const st = state();
  const now = Date.now();
  const out = new Map<number, LiveResult>();
  const mustCompute: OverviewClient[] = [];
  const stale: OverviewClient[] = [];

  for (const c of clients) {
    const entry = opts.refresh ? null : readEntry(c.id);
    if (!entry || entry.fp !== fingerprint(c, agencyKey) || now - entry.computedAt > MAX_STALE_MS) {
      mustCompute.push(c);
      continue;
    }
    out.set(c.id, { parts: entry.parts, asOf: entry.computedAt, refreshing: false });
    if (now - entry.computedAt >= freshFor(c, entry.parts)) stale.push(c);
  }

  refreshBehindTheResponse(stale, agencyKey);

  // Nothing usable is kept for these (first look, edited connection, or forced): wait.
  await mapLimit(biggestFirst(mustCompute), CONCURRENCY, async (c) => {
    try {
      const e = await recompute(c, agencyKey, !!opts.refresh);
      out.set(c.id, { parts: e.parts, asOf: e.computedAt, refreshing: false });
    } catch (e) {
      // computeLiveParts doesn't throw; this is for a failure to even start (a bug), and
      // the row should still render rather than take the whole page down.
      console.error(`[overview] live figures failed for ${c.name} (client #${c.id}): ${errMsg(e)}`);
      out.set(c.id, { parts: baseParts(c), asOf: Date.now(), refreshing: false });
    }
  });

  for (const c of stale) {
    const r = out.get(c.id)!;
    r.refreshing = st.pending.has(c.id) || st.inflight.has(c.id);
  }
  return out;
}

// ── Test hooks ──────────────────────────────────────────────────────────────
export function resetOverviewLiveForTests(): void {
  const st = state();
  st.inflight.clear();
  st.pending.clear();
  st.lastAttempt.clear();
}

// Resolves once no computation is queued or running (a background refresh has landed).
export async function overviewLiveIdle(): Promise<void> {
  const st = state();
  while (st.pending.size > 0 || st.inflight.size > 0) {
    await Promise.allSettled([...st.inflight.values()].map((f) => f.promise));
    await new Promise((r) => setTimeout(r, 0));
  }
}
