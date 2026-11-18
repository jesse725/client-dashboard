// Shared fixtures for the integration tests: throwaway clients in the
// in-memory database, and a fake HighLevel that speaks just enough of its API
// (pagination, rate limits, failures) for the sync to run against.

import { getDb } from '@/lib/db';
import type { GhlSourceDeps } from '@/lib/leadTracker/ghlSource';

export const T0 = Date.parse('2026-10-10T18:00:00.000Z');
export const MIN = 60_000;
export const DAY = 86_400_000;

export const isoAt = (ms: number) => new Date(ms).toISOString();

export function resetTrackerData() {
  const db = getDb();
  db.exec(`
    DELETE FROM tracker_sync_runs;
    DELETE FROM tracker_lead_events;
    DELETE FROM tracker_leads;
    DELETE FROM tracker_stage_map;
    DELETE FROM tracker_client_state;
    DELETE FROM tracker_settings;
  `);
}

let slugCounter = 0;

export function addClient(over: {
  name?: string;
  locationId?: string | null;
  pipelineId?: string | null;
  apiKey?: string | null;
  clientStatus?: string;
  onboardStatus?: string;
  dateLaunched?: string | null;
  // Which side of Client Success: 'av' (the default) or 'alf'
  vertical?: 'av' | 'alf';
  stages?: { leads?: string; contacted?: string; unqualified?: string; phone?: string; inhome?: string };
} = {}): number {
  const db = getDb();
  slugCounter++;
  const r = db.prepare(
    `INSERT INTO clients (name, slug, ghl_api_key, ghl_location_id, ghl_pipeline_id, client_status, onboard_status,
       date_launched, stage_leads, stage_contacted, stage_unqualified, stage_phone, stage_inhome, vertical)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    over.name ?? `Test Client ${slugCounter}`,
    `test-client-${slugCounter}-${Math.random().toString(36).slice(2, 7)}`,
    over.apiKey === undefined ? 'pit-test-key' : over.apiKey,
    over.locationId === undefined ? `loc-${slugCounter}` : over.locationId,
    over.pipelineId === undefined ? `pipe-${slugCounter}` : over.pipelineId,
    over.clientStatus ?? 'Active',
    over.onboardStatus ?? 'active',
    over.dateLaunched ?? '2026-01-01',
    over.stages?.leads ?? null,
    over.stages?.contacted ?? null,
    over.stages?.unqualified ?? null,
    over.stages?.phone ?? null,
    over.stages?.inhome ?? null,
    over.vertical ?? 'av',
  );
  return Number(r.lastInsertRowid);
}

export function clientRow(id: number) {
  return getDb().prepare('SELECT ghl_location_id AS loc, ghl_pipeline_id AS pipe FROM clients WHERE id = ?').get(id) as { loc: string; pipe: string };
}

// ── Fake HighLevel ───────────────────────────────────────────────────────────
export interface FakeStage { id: string; name: string; position: number }

export interface FakeOpp {
  id: string;
  stage: string;
  created: number | string;
  changed?: number | string | null;
  status?: string;
  source?: string | null;
  contactId?: string | null;
  contactName?: string | null;
  email?: string | null;
  phone?: string | null;
  // Written verbatim to the response's `name`
  name?: string;
}

export interface Failure {
  match: RegExp;
  status: number;
  headers?: Record<string, string>;
  // How many matching requests to fail (default: forever)
  times?: number;
  body?: unknown;
}

export class FakeGhl {
  stages = new Map<string, FakeStage[]>(); // by `${loc}:${pipe}`
  opps = new Map<string, FakeOpp[]>();
  appointments = new Map<string, unknown[]>();
  failures: Failure[] = [];
  // Skip the cursor on full pages (simulates a truncated, untrustworthy list).
  dropCursor = false;
  pageSize = 100;
  calls: { method: string; url: string }[] = [];
  sleeps: number[] = [];
  nowMs = T0;

  key(loc: string, pipe: string) { return `${loc}:${pipe}`; }

  setPipeline(loc: string, pipe: string, stages: FakeStage[]) { this.stages.set(this.key(loc, pipe), stages); }
  setOpps(loc: string, pipe: string, opps: FakeOpp[]) { this.opps.set(this.key(loc, pipe), opps); }

  get deps(): GhlSourceDeps {
    return {
      fetch: async (url, init) => this.handle(url, init),
      sleep: async (ms) => { this.sleeps.push(ms); },
      random: () => 0.5,
      now: () => this.nowMs,
    };
  }

  private json(body: unknown, status = 200, headers: Record<string, string> = {}) {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
  }

  private async handle(rawUrl: string, init: RequestInit): Promise<Response> {
    this.calls.push({ method: (init.method ?? 'GET').toUpperCase(), url: rawUrl });
    for (const f of this.failures) {
      if (f.match.test(rawUrl) && (f.times === undefined || f.times > 0)) {
        if (f.times !== undefined) f.times--;
        return this.json(f.body ?? { message: 'failure' }, f.status, f.headers);
      }
    }
    const url = new URL(rawUrl);

    if (url.pathname === '/opportunities/pipelines') {
      const loc = url.searchParams.get('locationId')!;
      const pipelines = [...this.stages.entries()]
        .filter(([k]) => k.startsWith(`${loc}:`))
        .map(([k, stages]) => ({ id: k.split(':')[1], name: `Pipeline ${k}`, stages }));
      return this.json({ pipelines });
    }

    if (url.pathname === '/opportunities/search') {
      const loc = url.searchParams.get('location_id')!;
      const pipe = url.searchParams.get('pipeline_id')!;
      const all = this.opps.get(this.key(loc, pipe)) ?? [];
      const limit = Math.min(Number(url.searchParams.get('limit') ?? 20), this.pageSize);
      const afterId = url.searchParams.get('startAfterId');
      let start = 0;
      if (afterId) start = all.findIndex((o) => o.id === afterId) + 1;
      const page = all.slice(start, start + limit);
      const last = page[page.length - 1];
      const hasMore = start + limit < all.length;
      const meta: Record<string, unknown> = { total: all.length };
      if (hasMore && !this.dropCursor && last) { meta.startAfter = Date.parse(String(last.created)) || 1; meta.startAfterId = last.id; }
      return this.json({
        opportunities: page.map((o) => ({
          id: o.id,
          name: o.name ?? o.contactName ?? 'Opportunity',
          pipelineId: pipe,
          pipelineStageId: o.stage,
          status: o.status ?? 'open',
          source: o.source === undefined ? 'Facebook form' : o.source,
          createdAt: typeof o.created === 'number' ? isoAt(o.created) : o.created,
          lastStageChangeAt: o.changed === null ? undefined : typeof o.changed === 'number' ? isoAt(o.changed) : o.changed,
          contactId: o.contactId === undefined ? `c-${o.id}` : o.contactId,
          // GHL always sends these; the tracker must never keep them.
          contact: {
            id: o.contactId === undefined ? `c-${o.id}` : o.contactId,
            name: o.contactName === undefined ? 'Test Person' : o.contactName,
            email: o.email === undefined ? 'secret.person@example.com' : o.email,
            phone: o.phone === undefined ? '+15551234567' : o.phone,
          },
        })),
        meta,
      });
    }

    const appt = url.pathname.match(/^\/contacts\/([^/]+)\/appointments$/);
    if (appt) return this.json({ events: this.appointments.get(decodeURIComponent(appt[1])) ?? [] });

    return this.json({ message: 'not found' }, 404);
  }

  get methods() { return new Set(this.calls.map((c) => c.method)); }
}

// Stages used by most tests — mirrors the shape of the agency's real template.
export const STAGES: FakeStage[] = [
  { id: 's-new', name: 'New Lead (Hot)', position: 0 },
  { id: 's-contacted', name: 'Contacted (Responded)', position: 1 },
  { id: 's-booked', name: 'Discovery Call Booked', position: 2 },
  { id: 's-showed', name: 'Quoted (Following Up)', position: 3 },
  { id: 's-won', name: 'Converted (Customer)', position: 4 },
  { id: 's-dead', name: 'Dead leads (5+ calls no response)', position: 5 },
];

// Dump every tracker table as one string, for "this value is nowhere" assertions.
export function dumpTrackerTables(): string {
  const db = getDb();
  const tables = ['tracker_client_state', 'tracker_stage_map', 'tracker_leads', 'tracker_lead_events', 'tracker_settings', 'tracker_sync_runs'];
  return tables.map((t) => JSON.stringify(db.prepare(`SELECT * FROM ${t}`).all())).join('\n');
}
