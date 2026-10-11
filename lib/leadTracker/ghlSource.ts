// Reads from GoHighLevel for the Lead Tracker. READ-ONLY by construction: every
// request here is a GET, and a test asserts it.
//
// Unlike lib/ghl.ts (whose default mode returns a PARTIAL list when a page
// fails — fine for a stats tile, wrong for a mirror, where a missing page would
// look like leads vanishing), this module is strict: a failed or truncated
// read throws, and the caller writes nothing.
//
// Version / parameter names are pinned to the 2021-07-28 API the whole
// dashboard already runs on. They are isolated here so a move to HighLevel's v3
// API is a one-file change.

import { GHL_V2, v2Headers } from '@/lib/ghl';
import { sanitizeContactName, sanitizeSource, toIso } from './sanitize';
import { zonedWallToInstantMs } from './tz';

// GHL's payloads are untrusted JSON: narrow, never assume.
type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : null);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : typeof v === 'number' ? String(v) : null);

export interface GhlSourceDeps {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  sleep: (ms: number) => Promise<void>;
  random: () => number;
  now: () => number;
}

export const defaultDeps: GhlSourceDeps = {
  fetch: (url, init) => fetch(url, init),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  random: Math.random,
  now: Date.now,
};

export type GhlErrorKind =
  | 'auth' | 'not_found' | 'rate_limit' | 'daily_limit' | 'server'
  | 'network' | 'timeout' | 'bad_response' | 'truncated' | 'client';

export class GhlError extends Error {
  constructor(public kind: GhlErrorKind, message: string, public status?: number) {
    super(message);
    this.name = 'GhlError';
  }
}

export interface GhlCredentials {
  apiKey: string;
  locationId: string;
  pipelineId: string;
}

export interface RequestContext {
  deps: GhlSourceDeps;
  // Absolute epoch-ms after which the whole client sync is abandoned.
  deadline: number;
}

export const REQUEST_TIMEOUT_MS = 20_000;
export const MAX_RETRIES = 3;
export const PAGE_LIMIT = 100;
// 20,000 opportunities. A runaway-loop guard that FAILS instead of silently truncating.
export const MAX_PAGES = 200;
const MAX_BACKOFF_MS = 30_000;

function backoffMs(attempt: number, random: () => number): number {
  return Math.min(MAX_BACKOFF_MS, 1000 * 2 ** attempt) * (0.5 + random() * 0.5);
}

function headerNumber(res: Response, name: string): number | null {
  const v = res.headers.get(name);
  if (v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function describeStatus(status: number): { kind: GhlErrorKind; message: string } {
  if (status === 401) return { kind: 'auth', message: 'GoHighLevel rejected the API key (expired, revoked, or not the right key).' };
  if (status === 403) return { kind: 'auth', message: "The API key is valid but isn't allowed to read this location — check its scopes and location access." };
  if (status === 404) return { kind: 'not_found', message: "GoHighLevel couldn't find that location or pipeline." };
  if (status === 429) return { kind: 'rate_limit', message: 'GoHighLevel rate limit reached.' };
  if (status >= 500) return { kind: 'server', message: 'GoHighLevel had a server error.' };
  return { kind: 'client', message: 'GoHighLevel rejected the request.' };
}

// One GET with a per-request timeout, bounded retries and rate-limit awareness.
// Retries 429 / 5xx / network failures; never retries auth or not-found, and
// never retries once GHL says the daily allowance is exhausted. The response
// body is never put in an error message (it can contain contact details).
async function getJson(url: string, apiKey: string, ctx: RequestContext): Promise<unknown> {
  const { deps } = ctx;
  for (let attempt = 0; ; attempt++) {
    if (deps.now() > ctx.deadline) throw new GhlError('timeout', 'The sync ran out of time before GoHighLevel finished responding.');

    let res: Response;
    try {
      res = await deps.fetch(url, {
        method: 'GET',
        headers: v2Headers(apiKey),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (e: unknown) {
      const errName = (e as { name?: string } | null)?.name;
      const timedOut = errName === 'TimeoutError' || errName === 'AbortError';
      if (attempt < MAX_RETRIES) {
        await deps.sleep(backoffMs(attempt, deps.random));
        continue;
      }
      throw timedOut
        ? new GhlError('timeout', 'GoHighLevel took too long to respond.')
        : new GhlError('network', "Couldn't reach GoHighLevel (network error).");
    }

    if (res.ok) {
      let body: unknown;
      try {
        body = await res.json();
      } catch {
        throw new GhlError('bad_response', 'GoHighLevel returned a response that was not valid JSON.', res.status);
      }
      // Be a good citizen near the burst limit: when the remaining allowance is
      // nearly gone, wait out the window rather than earning a 429.
      const remaining = headerNumber(res, 'X-RateLimit-Remaining');
      const interval = headerNumber(res, 'X-RateLimit-Interval-Milliseconds');
      if (remaining !== null && remaining <= 2 && interval !== null) {
        await deps.sleep(Math.min(interval, MAX_BACKOFF_MS));
      }
      return body;
    }

    const status = res.status;
    if (status === 429) {
      if (headerNumber(res, 'X-RateLimit-Daily-Remaining') === 0) {
        throw new GhlError('daily_limit', "GoHighLevel's daily request allowance for this location is used up.", 429);
      }
      if (attempt < MAX_RETRIES) {
        const retryAfter = headerNumber(res, 'Retry-After');
        const interval = headerNumber(res, 'X-RateLimit-Interval-Milliseconds');
        const waits = [backoffMs(attempt, deps.random)];
        if (retryAfter !== null) waits.push(retryAfter * 1000);
        if (interval !== null) waits.push(interval);
        await deps.sleep(Math.min(MAX_BACKOFF_MS, Math.max(...waits)));
        continue;
      }
    } else if (status >= 500 && attempt < MAX_RETRIES) {
      await deps.sleep(backoffMs(attempt, deps.random));
      continue;
    }

    const d = describeStatus(status);
    throw new GhlError(d.kind, `${d.message} (HTTP ${status})`, status);
  }
}

// ── Stages ───────────────────────────────────────────────────────────────────
export interface GhlStageInfo {
  id: string;
  name: string;
  position: number;
}

export async function fetchPipelineStages(creds: GhlCredentials, ctx: RequestContext): Promise<GhlStageInfo[]> {
  const url = `${GHL_V2}/opportunities/pipelines?locationId=${encodeURIComponent(creds.locationId)}`;
  const data = obj(await getJson(url, creds.apiKey, ctx));
  const pipeline = arr(data?.pipelines).map(obj).find((p) => p !== null && str(p.id) === creds.pipelineId);
  if (!pipeline) {
    throw new GhlError('not_found', "That pipeline wasn't found in the client's GoHighLevel location — it may have been deleted or the pipeline ID is wrong.");
  }
  return arr(pipeline.stages)
    .map(obj)
    .filter((s): s is Obj => s !== null && str(s.id) !== null)
    .map((s, i) => ({
      id: str(s.id) as string,
      name: (str(s.name) ?? '').trim() || '(unnamed stage)',
      position: Number.isFinite(Number(s.position)) ? Number(s.position) : i,
    }))
    .sort((a, b) => a.position - b.position);
}

// ── Opportunities ────────────────────────────────────────────────────────────
// What the tracker keeps from an opportunity. GHL also sends the contact's
// email and phone on every row (there is no field projection); they are read
// here ONLY to be discarded — nothing below this function ever sees them.
export interface TrackerOpportunity {
  id: string;
  contactId: string | null;
  contactName: string;
  stageId: string | null;
  status: string | null;
  source: string | null;
  createdAt: string;
  stageChangedAt: string | null;
}

export function toTrackerOpportunity(o: unknown): TrackerOpportunity | null {
  const r = obj(o);
  const id = r ? str(r.id) : null;
  if (!r || !id) return null;
  const createdAt = toIso(r.createdAt) ?? toIso(r.dateAdded);
  // A lead with no creation date can't be windowed or aged — skip it rather than invent one.
  if (!createdAt) return null;
  const contact = obj(r.contact);
  return {
    id,
    contactId: str(r.contactId) ?? str(contact?.id),
    contactName: sanitizeContactName(str(contact?.name), str(r.name)),
    stageId: str(r.pipelineStageId),
    status: typeof r.status === 'string' ? r.status.toLowerCase() : null,
    source: sanitizeSource(r.source),
    createdAt,
    stageChangedAt: toIso(r.lastStageChangeAt),
  };
}

export interface OpportunityFetch {
  opportunities: TrackerOpportunity[];
  // Raw rows GHL sent, before any were skipped for lacking an id/creation date.
  fetched: number;
  pages: number;
}

// Every opportunity in the pipeline, or a thrown error — never a partial list.
// Termination mirrors the rules proven in lib/ghl.ts (a short page, or having
// collected meta.total), but a full page with no usable cursor is a failure here
// rather than a quiet stop.
export async function fetchPipelineOpportunities(creds: GhlCredentials, ctx: RequestContext): Promise<OpportunityFetch> {
  const byId = new Map<string, TrackerOpportunity>();
  let raw = 0;
  let startAfter: string | undefined;
  let startAfterId: string | undefined;
  let pages = 0;
  let complete = false;

  while (pages < MAX_PAGES) {
    const qs = new URLSearchParams({
      location_id: creds.locationId,
      pipeline_id: creds.pipelineId,
      status: 'all',
      limit: String(PAGE_LIMIT),
    });
    if (startAfter !== undefined && startAfterId !== undefined) {
      qs.set('startAfter', startAfter);
      qs.set('startAfterId', startAfterId);
    }
    const data = obj(await getJson(`${GHL_V2}/opportunities/search?${qs.toString()}`, creds.apiKey, ctx));
    pages++;

    if (!data || !Array.isArray(data.opportunities)) {
      throw new GhlError('bad_response', 'GoHighLevel returned an unexpected opportunities response.');
    }
    const rows: unknown[] = data.opportunities;
    const meta = obj(data.meta);
    raw += rows.length;
    for (const row of rows) {
      const t = toTrackerOpportunity(row);
      if (t) byId.set(t.id, t);
    }

    const total = typeof meta?.total === 'number' ? meta.total : null;
    if (rows.length === 0 || rows.length < PAGE_LIMIT || (total !== null && raw >= total)) {
      complete = true;
      break;
    }

    const nextAfter = meta?.startAfter;
    const nextAfterId = meta?.startAfterId;
    if (nextAfter === undefined || nextAfter === null || !nextAfterId) {
      throw new GhlError('truncated', "GoHighLevel returned a full page of leads with no way to fetch the next one, so the list can't be trusted as complete.");
    }
    const a = String(nextAfter);
    const b = String(nextAfterId);
    if (a === startAfter && b === startAfterId) {
      throw new GhlError('truncated', 'GoHighLevel paging stopped advancing, so the list can\'t be trusted as complete.');
    }
    startAfter = a;
    startAfterId = b;
  }

  if (!complete) {
    throw new GhlError('truncated', `This pipeline has more than ${MAX_PAGES * PAGE_LIMIT} opportunities — too many to mirror safely.`);
  }
  return { opportunities: [...byId.values()], fetched: raw, pages };
}

// ── Appointments ─────────────────────────────────────────────────────────────
// A timestamp WITH an offset (or Z) is unambiguous. A naive "YYYY-MM-DD
// HH:mm[:ss]" has no zone — GHL doesn't say which — so it is read in the
// configured timezone; the pre-rollout check on a real client confirms it.
const NAIVE = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/;

export function parseGhlTimestamp(raw: unknown, tz: string): string | null {
  if (typeof raw === 'number') return toIso(raw);
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  const m = NAIVE.exec(s);
  if (m) {
    const ms = zonedWallToInstantMs(
      { year: +m[1], month: +m[2], day: +m[3], hour: +m[4], minute: +m[5], second: m[6] ? +m[6] : 0 },
      tz,
    );
    return Number.isNaN(ms) ? null : new Date(ms).toISOString();
  }
  return toIso(s);
}

export interface AppointmentInfo {
  startTime: string;
  status: string | null;
}

export async function fetchContactAppointments(
  creds: Pick<GhlCredentials, 'apiKey'>,
  contactId: string,
  tz: string,
  ctx: RequestContext,
): Promise<AppointmentInfo[]> {
  const url = `${GHL_V2}/contacts/${encodeURIComponent(contactId)}/appointments`;
  const data = obj(await getJson(url, creds.apiKey, ctx));
  const out: AppointmentInfo[] = [];
  for (const raw of arr(data?.events)) {
    const e = obj(raw);
    if (!e || e.deleted === true) continue;
    const startTime = parseGhlTimestamp(e.startTime, tz);
    if (!startTime) continue;
    const status = str(e.appointmentStatus) ?? str(e.status);
    out.push({ startTime, status: status ? status.toLowerCase() : null });
  }
  return out;
}

const DEAD_APPOINTMENT_STATUSES = new Set(['cancelled', 'canceled', 'invalid']);

// The appointment a lead should show: the nearest upcoming one, otherwise the
// most recent past one. Cancelled / invalid appointments don't count.
export function pickAppointment(events: readonly AppointmentInfo[], nowMs: number): string | null {
  const live = events.filter((e) => !(e.status && DEAD_APPOINTMENT_STATUSES.has(e.status)));
  if (live.length === 0) return null;
  const times = live.map((e) => Date.parse(e.startTime)).filter((t) => !Number.isNaN(t));
  const upcoming = times.filter((t) => t >= nowMs).sort((a, b) => a - b);
  if (upcoming.length > 0) return new Date(upcoming[0]).toISOString();
  const past = times.sort((a, b) => b - a);
  return past.length > 0 ? new Date(past[0]).toISOString() : null;
}
