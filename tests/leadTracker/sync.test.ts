import { beforeEach, describe, expect, it } from 'vitest';
import { getDb } from '@/lib/db';
import { actorFromSession } from '@/lib/leadTracker/access';
import { effectiveHistory, expectedDerived } from '@/lib/leadTracker/mirror';
import * as repo from '@/lib/leadTracker/repo';
import { resetRuntimeForTests } from '@/lib/leadTracker/state';
import { getMapping, saveMapping, updateSettings } from '@/lib/leadTracker/store';
import { syncAllClients, syncClient } from '@/lib/leadTracker/sync';
import { StageKey } from '@/lib/leadTracker/stages';
import {
  DAY, FakeGhl, FakeOpp, MIN, STAGES, T0, addClient, dumpTrackerTables, isoAt, resetTrackerData,
} from './harness';

const admin = actorFromSession(
  { user: { role: 'admin', id: '1', email: 'admin@example.com', name: 'Admin' } },
  { adminUserExists: () => true, employeeIsActive: () => true },
)!;

let g: FakeGhl;

beforeEach(() => {
  resetTrackerData();
  getDb().exec(`DELETE FROM clients`);
  resetRuntimeForTests();
  g = new FakeGhl();
});

// What an admin does in the mapping panel: confirm each stage.
function premap(clientId: number, stages: typeof STAGES, mapping: Record<string, StageKey>) {
  repo.ensureClientState(clientId);
  repo.upsertStages(clientId, stages, new Map());
  repo.setMapping(clientId, Object.entries(mapping).map(([ghlStageId, canonicalStage]) => ({ ghlStageId, canonicalStage })), 'test', isoAt(T0));
}

const FULL_MAP: Record<string, StageKey> = {
  's-new': 'new', 's-contacted': 'contacted', 's-booked': 'booked', 's-showed': 'showed', 's-won': 'won', 's-dead': 'dead',
};

function setup(opps: FakeOpp[], opts: { map?: Record<string, StageKey> | null; stages?: typeof STAGES } = {}) {
  const loc = `L-${Math.random().toString(36).slice(2, 6)}`;
  const pipe = `P-${Math.random().toString(36).slice(2, 6)}`;
  const id = addClient({ locationId: loc, pipelineId: pipe });
  const stages = opts.stages ?? STAGES;
  g.setPipeline(loc, pipe, stages);
  g.setOpps(loc, pipe, opps);
  if (opts.map !== null) premap(id, stages, opts.map ?? FULL_MAP);
  return { id, loc, pipe };
}

const sync = (id: number, trigger: 'timer' | 'manual' = 'timer') => syncClient(id, { trigger, deps: g.deps });
const leads = (id: number) => repo.allLeadsForClient(id);
const lead = (id: number, opp: string) => leads(id).find((l) => l.ghlOpportunityId === opp)!;
const eventCount = () => repo.countEvents();
const advance = (ms: number) => { g.nowMs += ms; };

function assertInvariant(clientId: number) {
  const settings = repo.loadSettings();
  const mapping = repo.mappingFor(clientId);
  const events = repo.eventsByLead(clientId);
  for (const l of leads(clientId)) {
    const evs = events.get(l.id) ?? [];
    const d = expectedDerived(l, evs, settings, mapping, isoAt(g.nowMs));
    expect({ stage: l.currentStage, at: l.stageChangedAt, reached: l.reachedOrder, due: l.callbackDueAt }, `lead ${l.ghlOpportunityId}`)
      .toEqual({ stage: d.currentStage, at: d.stageChangedAt, reached: d.reachedOrder, due: d.callbackDueAt });
    // History stays coherent: its last effective stage is where the lead is now.
    if (l.currentStage) {
      const eff = effectiveHistory(evs, mapping);
      expect(eff[eff.length - 1], `history of ${l.ghlOpportunityId}`).toBe(l.currentStage);
    }
  }
}

describe('first sync', () => {
  it('mirrors only the last 90 days, and records the run', async () => {
    const { id } = setup([
      { id: 'recent', stage: 's-new', created: T0 - 10 * DAY },
      { id: 'old', stage: 's-new', created: T0 - 100 * DAY },
    ]);
    const o = await sync(id);
    expect(o).toMatchObject({ status: 'ok', fetched: 2, created: 1, updated: 0, stageChanges: 0 });
    expect(leads(id).map((l) => l.ghlOpportunityId)).toEqual(['recent']);

    const state = repo.getClientState(id)!;
    expect(state.syncStatus).toBe('ok');
    expect(state.lastSyncAt).toBe(isoAt(T0));
    expect(Date.parse(state.scopeSince!)).toBe(T0 - 90 * DAY);
    expect(repo.getRun(o.runId!)).toMatchObject({ status: 'ok', fetched: 2, created: 1 });
  });

  it('a lead already past the 90-day mark is still updated once it is being tracked', async () => {
    const { id, loc, pipe } = setup([{ id: 'a', stage: 's-new', created: T0 - 85 * DAY, changed: T0 - 85 * DAY }]);
    await sync(id);
    advance(10 * DAY); // now 95 days old
    g.setOpps(loc, pipe, [{ id: 'a', stage: 's-contacted', created: T0 - 85 * DAY, changed: g.nowMs - MIN }]);
    await sync(id);
    expect(lead(id, 'a').currentStage).toBe('contacted');
  });

  it('shows leads in an unmapped stage as Unmapped, without writing history', async () => {
    const { id } = setup([{ id: 'a', stage: 's-new', created: T0 - DAY }], { map: null });
    await sync(id);
    expect(lead(id, 'a').currentStage).toBeNull();
    expect(eventCount()).toBe(0);
    const m = getMapping(admin, id);
    expect(m.complete).toBe(false);
    expect(m.unmapped).toBe(STAGES.length);
    // …and the stage list arrives with suggestions that are NOT applied.
    expect(m.stages.find((s) => s.ghlStageId === 's-new')).toMatchObject({ canonicalStage: null, suggestedStage: 'new', confirmed: false });
  });
});

describe('idempotency and events', () => {
  it('re-running against unchanged data changes nothing and writes no events', async () => {
    const { id } = setup([
      { id: 'a', stage: 's-new', created: T0 - DAY, changed: T0 - DAY },
      { id: 'b', stage: 's-booked', created: T0 - 2 * DAY, changed: T0 - DAY },
    ]);
    const first = await sync(id);
    expect(first).toMatchObject({ created: 2, updated: 0 });
    const events = eventCount();
    const rows = JSON.stringify(leads(id));

    advance(5 * MIN);
    const second = await sync(id);
    expect(second).toMatchObject({ status: 'ok', created: 0, updated: 0, stageChanges: 0 });
    expect(eventCount()).toBe(events);
    expect(JSON.stringify(leads(id))).toBe(rows); // not even updated_at moved
  });

  it('writes exactly one event per canonical stage change', async () => {
    const { id, loc, pipe } = setup([{ id: 'a', stage: 's-new', created: T0 - DAY, changed: T0 - DAY }]);
    await sync(id);
    expect(eventCount()).toBe(1); // first sighting: null → New

    advance(6 * MIN);
    g.setOpps(loc, pipe, [{ id: 'a', stage: 's-contacted', created: T0 - DAY, changed: T0 + 5 * MIN }]);
    const o = await sync(id);
    expect(o).toMatchObject({ updated: 1, stageChanges: 1 });
    expect(eventCount()).toBe(2);

    advance(5 * MIN);
    await sync(id);
    expect(eventCount()).toBe(2);

    const l = lead(id, 'a');
    expect(l).toMatchObject({ currentStage: 'contacted', reachedOrder: 1, stageChangedAt: isoAt(T0 + 5 * MIN) });
    const [, second] = repo.eventsForLead(l.id);
    expect(second).toMatchObject({ fromStage: 'new', toStage: 'contacted', occurredAt: isoAt(T0 + 5 * MIN), detectedAt: isoAt(g.nowMs - 5 * MIN) });
    assertInvariant(id);
  });

  it('a raw move between two stages that mean the same thing is not a stage change', async () => {
    const stages = [...STAGES, { id: 's-contacted-b', name: 'Contacted (Follow up)', position: 9 }];
    const { id, loc, pipe } = setup(
      [{ id: 'a', stage: 's-contacted', created: T0 - DAY, changed: T0 - DAY }],
      { stages, map: { ...FULL_MAP, 's-contacted-b': 'contacted' } },
    );
    await sync(id);
    const before = lead(id, 'a');

    advance(10 * MIN);
    g.setOpps(loc, pipe, [{ id: 'a', stage: 's-contacted-b', created: T0 - DAY, changed: T0 + 5 * MIN }]);
    const o = await sync(id);
    expect(o).toMatchObject({ updated: 1, stageChanges: 0 });
    expect(eventCount()).toBe(1);
    const after = lead(id, 'a');
    expect(after.ghlStageId).toBe('s-contacted-b'); // raw stage followed GHL…
    expect(after.stageChangedAt).toBe(before.stageChangedAt); // …but the time-in-stage clock did not restart
  });

  it('reached order survives a lead going Dead', async () => {
    const { id, loc, pipe } = setup([{ id: 'a', stage: 's-booked', created: T0 - 3 * DAY, changed: T0 - 2 * DAY }]);
    await sync(id);
    advance(10 * MIN);
    g.setOpps(loc, pipe, [{ id: 'a', stage: 's-dead', created: T0 - 3 * DAY, changed: T0 + MIN }]);
    await sync(id);
    expect(lead(id, 'a')).toMatchObject({ currentStage: 'dead', reachedOrder: 2 });
    assertInvariant(id);
  });
});

describe('reading GoHighLevel', () => {
  it('follows pagination to the end', async () => {
    const many: FakeOpp[] = Array.from({ length: 250 }, (_, i) => ({ id: `o${i}`, stage: 's-new', created: T0 - DAY + i }));
    const { id } = setup(many);
    const o = await sync(id);
    expect(o).toMatchObject({ status: 'ok', fetched: 250, created: 250 });
    expect(g.calls.filter((c) => c.url.includes('/opportunities/search'))).toHaveLength(3);
  });

  it('only ever sends GET requests (it never writes to GoHighLevel)', async () => {
    const { id } = setup([{ id: 'a', stage: 's-booked', created: T0 - DAY }]);
    await sync(id);
    expect(g.calls.length).toBeGreaterThan(0);
    expect([...g.methods]).toEqual(['GET']);
  });

  it('waits out a 429 using Retry-After, then succeeds', async () => {
    const { id } = setup([{ id: 'a', stage: 's-new', created: T0 - DAY }]);
    g.failures.push({ match: /opportunities\/search/, status: 429, headers: { 'Retry-After': '3' }, times: 1 });
    const o = await sync(id);
    expect(o.status).toBe('ok');
    expect(g.sleeps.some((ms) => ms >= 3000)).toBe(true);
    expect(g.calls.filter((c) => c.url.includes('/opportunities/search'))).toHaveLength(2);
  });

  it('retries a server error with growing backoff, then gives up and records it', async () => {
    const { id } = setup([{ id: 'a', stage: 's-new', created: T0 - DAY }]);
    g.failures.push({ match: /opportunities\/search/, status: 502 });
    const o = await sync(id);
    expect(o.status).toBe('error');
    expect(o.error).toMatch(/server error/i);
    expect(g.calls.filter((c) => c.url.includes('/opportunities/search'))).toHaveLength(4); // 1 + 3 retries
    expect(g.sleeps).toHaveLength(3);
    expect(g.sleeps[1]).toBeGreaterThan(g.sleeps[0]);
    expect(repo.getClientState(id)).toMatchObject({ syncStatus: 'error' });
  });

  it('does not retry a rejected key', async () => {
    const { id } = setup([{ id: 'a', stage: 's-new', created: T0 - DAY }]);
    g.failures.push({ match: /opportunities\/pipelines/, status: 401 });
    const o = await sync(id);
    expect(o.status).toBe('error');
    expect(o.error).toMatch(/rejected the API key/i);
    expect(g.calls).toHaveLength(1);
  });

  it('stops immediately when the daily allowance is gone', async () => {
    const { id } = setup([{ id: 'a', stage: 's-new', created: T0 - DAY }]);
    g.failures.push({ match: /opportunities\/pipelines/, status: 429, headers: { 'X-RateLimit-Daily-Remaining': '0' } });
    const o = await sync(id);
    expect(o.error).toMatch(/daily/i);
    expect(g.calls).toHaveLength(1);
  });

  it('records a missing pipeline as that client\'s error without making a request', async () => {
    const id = addClient({ pipelineId: null });
    const o = await sync(id);
    expect(o.status).toBe('error');
    expect(o.error).toMatch(/pipeline/i);
    expect(g.calls).toHaveLength(0);
  });
});

describe('failure isolation and truncation', () => {
  it("one client's failure does not affect the others", async () => {
    const a = setup([{ id: 'a1', stage: 's-new', created: T0 - DAY }]);
    const b = setup([{ id: 'b1', stage: 's-new', created: T0 - DAY }, { id: 'b2', stage: 's-contacted', created: T0 - DAY }]);

    // A syncs fine once, so there is something to protect.
    await sync(a.id);
    const aSyncedAt = repo.getClientState(a.id)!.lastSyncAt;
    advance(10 * MIN);

    g.failures.push({ match: new RegExp(`location_id=${a.loc}`), status: 500 });
    const outcomes = await syncAllClients({ trigger: 'timer', deps: g.deps });
    const byId = new Map(outcomes.map((o) => [o.clientId, o]));

    expect(byId.get(a.id)).toMatchObject({ status: 'error' });
    expect(byId.get(b.id)).toMatchObject({ status: 'ok', created: 2 });
    expect(leads(b.id)).toHaveLength(2);
    // A keeps what it had, and still reports the time of its last GOOD sync.
    expect(leads(a.id)).toHaveLength(1);
    expect(repo.getClientState(a.id)).toMatchObject({ syncStatus: 'error', lastSyncAt: aSyncedAt });
    expect(repo.getClientState(b.id)).toMatchObject({ syncStatus: 'ok' });
  });

  it('a truncated list fails the sync instead of being trusted (no tombstoning, no writes)', async () => {
    const many: FakeOpp[] = Array.from({ length: 150 }, (_, i) => ({ id: `o${i}`, stage: 's-new', created: T0 - DAY + i }));
    const { id, loc, pipe } = setup(many.slice(0, 50));
    await sync(id);
    expect(leads(id)).toHaveLength(50);

    advance(5 * MIN);
    g.setOpps(loc, pipe, many);
    g.dropCursor = true; // a full page with no way to reach the next one
    const o = await sync(id);
    expect(o.status).toBe('error');
    expect(o.error).toMatch(/complete/i);
    expect(leads(id)).toHaveLength(50); // nothing new was written…
    expect(leads(id).every((l) => l.missedSyncs === 0 && l.removedAt === null)).toBe(true); // …and nothing was tombstoned
  });

  it('hides a lead that disappears from GHL after three complete reads, and restores it if it returns', async () => {
    const both: FakeOpp[] = [
      { id: 'keep', stage: 's-new', created: T0 - DAY },
      { id: 'gone', stage: 's-new', created: T0 - DAY },
    ];
    const { id, loc, pipe } = setup(both);
    await sync(id);

    g.setOpps(loc, pipe, [both[0]]);
    for (let i = 1; i <= 2; i++) {
      advance(5 * MIN);
      await sync(id);
      expect(lead(id, 'gone')).toMatchObject({ missedSyncs: i, removedAt: null });
    }
    advance(5 * MIN);
    const o = await sync(id);
    expect(o.tombstoned).toBe(1);
    expect(lead(id, 'gone').removedAt).not.toBeNull();
    expect(repo.countLeads({ clientId: id }, isoAt(g.nowMs))).toBe(1);

    g.setOpps(loc, pipe, both);
    advance(5 * MIN);
    await sync(id);
    expect(lead(id, 'gone')).toMatchObject({ missedSyncs: 0, removedAt: null });
    expect(repo.countLeads({ clientId: id }, isoAt(g.nowMs))).toBe(2);
  });

  it('starts over when the client is re-pointed at a different pipeline', async () => {
    const { id, loc } = setup([{ id: 'a', stage: 's-new', created: T0 - DAY }]);
    await sync(id);
    expect(leads(id)).toHaveLength(1);

    g.setPipeline(loc, 'P-other', [{ id: 'x-new', name: 'New', position: 0 }]);
    g.setOpps(loc, 'P-other', [{ id: 'z', stage: 'x-new', created: T0 - 2 * DAY }]);
    getDb().prepare('UPDATE clients SET ghl_pipeline_id = ? WHERE id = ?').run('P-other', id);
    advance(5 * MIN);
    await sync(id);

    expect(leads(id).map((l) => l.ghlOpportunityId)).toEqual(['z']);
    expect(repo.listStageMap(id).map((s) => s.ghlStageId)).toEqual(['x-new']);
  });
});

describe('personal data', () => {
  it('never stores a phone number or email address, even when GHL uses one as the name', async () => {
    const { id } = setup([
      { id: 'a', stage: 's-new', created: T0 - DAY, contactName: 'Jane Doe', email: 'jane.doe@example.com', phone: '+1 (555) 867-5309' },
      { id: 'b', stage: 's-new', created: T0 - DAY, contactName: 'leaky.name@example.com', email: 'x@example.com', phone: '5558675309' },
      { id: 'c', stage: 's-new', created: T0 - DAY, contactName: '+1 555 867 5309', source: 'person@example.com' },
    ]);
    await sync(id);

    expect(lead(id, 'a').contactName).toBe('Jane Doe');
    expect(lead(id, 'b').contactName).toBe('Unnamed contact');
    expect(lead(id, 'c')).toMatchObject({ contactName: 'Unnamed contact', source: null });

    const dump = dumpTrackerTables();
    for (const secret of ['@example.com', '8675309', '867-5309', 'secret.person', '5551234567', 'leaky.name']) {
      expect(dump, `tracker tables contain "${secret}"`).not.toContain(secret);
    }
  });
});

describe('appointments', () => {
  const booked = (over: Partial<FakeOpp> = {}): FakeOpp => ({ id: 'a', stage: 's-booked', created: T0 - DAY, changed: T0 - DAY, contactId: 'c-1', ...over });

  it('picks the nearest upcoming appointment and ignores cancelled ones', async () => {
    const { id } = setup([booked()]);
    g.appointments.set('c-1', [
      { startTime: '2026-10-09T10:00:00-07:00', appointmentStatus: 'showed' },
      { startTime: '2026-10-11T09:00:00-07:00', appointmentStatus: 'cancelled' },
      { startTime: '2026-10-13T09:00:00-07:00', appointmentStatus: 'confirmed' },
      { startTime: '2026-10-20T09:00:00-07:00', appointmentStatus: 'confirmed' },
    ]);
    await sync(id);
    expect(lead(id, 'a').appointmentAt).toBe('2026-10-13T16:00:00.000Z');
  });

  it('reads a timestamp without an offset in the configured timezone', async () => {
    const { id } = setup([booked()]);
    g.appointments.set('c-1', [{ startTime: '2026-10-13 09:00:00', appointmentStatus: 'new' }]);
    await sync(id);
    expect(lead(id, 'a').appointmentAt).toBe('2026-10-13T16:00:00.000Z'); // 9am PDT
  });

  it('treats a key without the scope as a warning, not a failed sync', async () => {
    const { id } = setup([booked()]);
    g.failures.push({ match: /\/contacts\//, status: 403 });
    const o = await sync(id);
    expect(o.status).toBe('ok');
    expect(o.warning).toMatch(/contacts\.readonly/);
    expect(lead(id, 'a').appointmentAt).toBeNull();
    expect(repo.getClientState(id)!.syncWarning).toMatch(/contacts\.readonly/);
  });

  it('does not look an appointment up again until it is stale', async () => {
    const { id } = setup([booked()]);
    g.appointments.set('c-1', [{ startTime: '2026-10-13T09:00:00-07:00', appointmentStatus: 'confirmed' }]);
    await sync(id);
    const lookups = () => g.calls.filter((c) => c.url.includes('/appointments')).length;
    expect(lookups()).toBe(1);
    advance(10 * MIN);
    await sync(id);
    expect(lookups()).toBe(1);
    advance(2 * 60 * MIN);
    await sync(id);
    expect(lookups()).toBe(2);
  });
});

describe('sharing one run per client', () => {
  it('concurrent triggers for the same client share a single run', async () => {
    const { id } = setup([{ id: 'a', stage: 's-new', created: T0 - DAY }]);
    const [a, b] = await Promise.all([sync(id, 'manual'), sync(id, 'manual')]);
    expect(a.runId).toBe(b.runId);
    expect(g.calls.filter((c) => c.url.includes('/opportunities/pipelines'))).toHaveLength(1);
    expect([a.reused, b.reused].filter(Boolean)).toHaveLength(1);
  });

  it('a manual sync right after a finished one is answered from it (cooldown)', async () => {
    const { id } = setup([{ id: 'a', stage: 's-new', created: T0 - DAY }]);
    await sync(id, 'manual');
    const before = g.calls.length;
    advance(5_000);
    const again = await sync(id, 'manual');
    expect(again.reused).toBe(true);
    expect(g.calls.length).toBe(before);
    advance(31_000);
    const later = await sync(id, 'manual');
    expect(later.reused).toBeFalsy();
  });
});

describe('cohort', () => {
  it('syncs real, non-churned clients only', async () => {
    const live = addClient({ name: 'Live' });
    addClient({ name: 'Churned', clientStatus: 'Churned' });
    addClient({ name: 'Pending', onboardStatus: 'pending' });
    expect(repo.listSyncCohortIds()).toEqual([live]);
  });
});

describe('mapping changes re-derive the mirror', () => {
  it('a corrected mapping relabels history and lowers reached order, without editing events', async () => {
    // "Quoted" was wrongly confirmed as Booked-adjacent Showed; it is really Booked.
    const { id } = setup(
      [
        { id: 'a', stage: 's-showed', created: T0 - 3 * DAY, changed: T0 - 2 * DAY },
        { id: 'b', stage: 's-contacted', created: T0 - 3 * DAY, changed: T0 - 2 * DAY },
      ],
    );
    await sync(id);
    expect(lead(id, 'a')).toMatchObject({ currentStage: 'showed', reachedOrder: 3 });
    const eventsBefore = JSON.stringify(repo.eventsForLead(lead(id, 'a').id));

    saveMapping(admin, id, { assignments: [{ ghlStageId: 's-showed', canonicalStage: 'booked' }] }, g.nowMs);

    expect(lead(id, 'a')).toMatchObject({ currentStage: 'booked', reachedOrder: 2 });
    expect(JSON.stringify(repo.eventsForLead(lead(id, 'a').id))).toBe(eventsBefore); // history rows untouched
    assertInvariant(id);
  });

  it('mapping a previously unmapped stage gives its leads a stage and a history entry', async () => {
    const { id } = setup([{ id: 'a', stage: 's-new', created: T0 - DAY, changed: T0 - DAY }], { map: null });
    await sync(id);
    expect(lead(id, 'a').currentStage).toBeNull();
    expect(eventCount()).toBe(0);

    saveMapping(admin, id, { assignments: [{ ghlStageId: 's-new', canonicalStage: 'new' }] }, g.nowMs);
    expect(lead(id, 'a')).toMatchObject({ currentStage: 'new', stageChangedAt: isoAt(T0 - DAY) });
    expect(eventCount()).toBe(1);
    assertInvariant(id);
  });

  it('changing a call-back standard re-derives every due time', async () => {
    const { id } = setup([{ id: 'a', stage: 's-new', created: T0 - DAY, changed: T0 - DAY }]);
    await sync(id);
    expect(lead(id, 'a').callbackDueAt).toBe(isoAt(T0 - DAY + 5 * MIN));

    updateSettings(admin, { standards: { new: { text: 'Within 15 minutes', unit: 'minutes', value: 15 } } }, g.nowMs);
    expect(lead(id, 'a').callbackDueAt).toBe(isoAt(T0 - DAY + 15 * MIN));
    assertInvariant(id);
  });

  it('refuses to map a stage that does not belong to the client', async () => {
    const a = setup([], {});
    const b = setup([], {});
    expect(() => saveMapping(admin, a.id, { assignments: [{ ghlStageId: 'nope', canonicalStage: 'new' }] })).toThrow(/does not belong/);
    expect(() => saveMapping(admin, b.id, { assignments: [{ ghlStageId: 's-new', canonicalStage: 'not-a-stage' }] })).toThrow(/one of the tracker stages/);
  });

  it('keeps the invariant across a busy sequence of moves, mapping edits and re-syncs', async () => {
    const { id, loc, pipe } = setup([
      { id: 'a', stage: 's-new', created: T0 - 5 * DAY, changed: T0 - 5 * DAY },
      { id: 'b', stage: 's-contacted', created: T0 - 4 * DAY, changed: T0 - 3 * DAY },
      { id: 'c', stage: 's-booked', created: T0 - 3 * DAY, changed: T0 - 2 * DAY },
    ]);
    await sync(id);
    const path: [string, string][] = [['a', 's-contacted'], ['b', 's-booked'], ['c', 's-showed'], ['a', 's-booked'], ['c', 's-won'], ['b', 's-dead']];
    const cur: Record<string, string> = { a: 's-new', b: 's-contacted', c: 's-booked' };
    let step = 0;
    for (const [opp, stage] of path) {
      cur[opp] = stage;
      advance(7 * MIN);
      step++;
      g.setOpps(loc, pipe, Object.entries(cur).map(([oid, st]) => ({
        id: oid, stage: st, created: T0 - 4 * DAY, changed: g.nowMs - MIN,
      })));
      await sync(id);
      if (step === 3) saveMapping(admin, id, { assignments: [{ ghlStageId: 's-booked', canonicalStage: 'rescheduled' }] }, g.nowMs);
      if (step === 5) updateSettings(admin, { timezone: 'America/New_York' }, g.nowMs);
      assertInvariant(id);
    }
  });
});
