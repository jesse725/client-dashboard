import { beforeEach, describe, expect, it } from 'vitest';
import { getDb } from '@/lib/db';
import { actorFromSession } from '@/lib/leadTracker/access';
import * as repo from '@/lib/leadTracker/repo';
import { resetRuntimeForTests } from '@/lib/leadTracker/state';
import { StageKey } from '@/lib/leadTracker/stages';
import { getLeadDetail, getMapping, getOverview, listLeadsPage, saveMapping, updateSettings } from '@/lib/leadTracker/store';
import { syncClient } from '@/lib/leadTracker/sync';
import { DAY, FakeGhl, FakeOpp, FakeStage, MIN, T0, addClient, isoAt, resetTrackerData } from './harness';

// What happened to every client's pipeline: it was fully mapped, then gained
// Attempt 1 / 2 / 3 between "New Lead" and "Contacted".
const HOUR = 60 * MIN;
const BEFORE: FakeStage[] = [
  { id: 's-new', name: 'New Lead (Hot)', position: 0 },
  { id: 's-contacted', name: 'Contacted (Responded)', position: 1 },
  { id: 's-booked', name: 'Discovery Call Booked', position: 2 },
  { id: 's-dead', name: 'Dead leads (5+ calls no response)', position: 3 },
];
const AFTER: FakeStage[] = [
  { id: 's-new', name: 'New Lead (Hot)', position: 0 },
  { id: 's-a1', name: 'Attempt 1', position: 1 },
  { id: 's-a2', name: 'Attempt 2', position: 2 },
  { id: 's-a3', name: 'Attempt 3', position: 3 },
  { id: 's-contacted', name: 'Contacted (Responded)', position: 4 },
  { id: 's-booked', name: 'Discovery Call Booked', position: 5 },
  { id: 's-dead', name: 'Dead leads (5+ calls no response)', position: 6 },
];
const CONFIRMED: Record<string, StageKey> = { 's-new': 'new', 's-contacted': 'contacted', 's-booked': 'booked', 's-dead': 'dead' };

const admin = actorFromSession(
  { user: { role: 'admin', id: '1', email: 'admin@example.com' } },
  { adminUserExists: () => true, employeeIsActive: () => true },
)!;

let g: FakeGhl;

beforeEach(() => {
  resetTrackerData();
  getDb().exec('DELETE FROM clients');
  resetRuntimeForTests();
  g = new FakeGhl();
  g.nowMs = T0;
});

const opp = (id: string, stage: string, changedAgoMs: number, over: Partial<FakeOpp> = {}): FakeOpp => ({
  id, stage, created: T0 - 3 * DAY, changed: T0 - changedAgoMs, contactName: `Lead ${id}`, ...over,
});
const sync = (id: number) => syncClient(id, { trigger: 'timer', deps: g.deps });
const names = (rows: { contactName: string }[]) => rows.map((r) => r.contactName.replace('Lead ', ''));

// A client that was already fully mapped on the OLD pipeline.
async function mappedClient(opps: FakeOpp[]) {
  const loc = `L-${Math.random().toString(36).slice(2, 6)}`;
  const pipe = `P-${Math.random().toString(36).slice(2, 6)}`;
  const id = addClient({ name: 'Updated Client', locationId: loc, pipelineId: pipe });
  g.setPipeline(loc, pipe, BEFORE);
  g.setOpps(loc, pipe, opps);
  repo.ensureClientState(id);
  repo.upsertStages(id, BEFORE, new Map());
  repo.setMapping(id, Object.entries(CONFIRMED).map(([ghlStageId, canonicalStage]) => ({ ghlStageId, canonicalStage })), 'admin', isoAt(T0));
  await sync(id);
  return { id, loc, pipe };
}

// …then GoHighLevel's pipeline gains the attempt stages and leads start moving through them.
async function pipelineGainsAttempts(c: { id: number; loc: string; pipe: string }, opps: FakeOpp[]) {
  g.setPipeline(c.loc, c.pipe, AFTER);
  g.setOpps(c.loc, c.pipe, opps);
  g.nowMs += 10 * MIN;
  await sync(c.id);
}

describe('a pipeline that gains Attempt 1 / 2 / 3', () => {
  it('picks up the new stages, suggests Attempting for each, and says exactly which need a choice', async () => {
    const c = await mappedClient([opp('a', 's-new', 2 * HOUR), opp('b', 's-contacted', DAY)]);
    expect(getMapping(admin, c.id).complete).toBe(true);

    await pipelineGainsAttempts(c, [opp('a', 's-a2', HOUR), opp('b', 's-contacted', DAY)]);

    const m = getMapping(admin, c.id);
    expect(m.complete).toBe(false);
    expect(m.unmapped).toBe(3);
    const attempts = m.stages.filter((s) => /^Attempt/.test(s.name));
    expect(attempts.map((s) => s.name)).toEqual(['Attempt 1', 'Attempt 2', 'Attempt 3']);
    expect(attempts.every((s) => s.suggestedStage === 'attempting' && s.canonicalStage === null && !s.confirmed)).toBe(true);
    // what was already confirmed is untouched
    expect(m.stages.find((s) => s.ghlStageId === 's-contacted')).toMatchObject({ canonicalStage: 'contacted', confirmed: true });

    const row = getOverview(admin, 30, g.nowMs).clients[0];
    const flag = row.flags.find((f) => f.key === 'needs_mapping')!;
    expect(flag.detail).toContain('"Attempt 1", "Attempt 2", "Attempt 3"');
    expect(row.flags.map((f) => f.key)).not.toContain('low_contact_rate'); // rates aren't judged mid-update
  });

  it('shows a lead that moved into an unmapped attempt stage as Unmapped, with its real stage name', async () => {
    const c = await mappedClient([opp('a', 's-new', 2 * HOUR)]);
    await pipelineGainsAttempts(c, [opp('a', 's-a2', 30 * MIN)]);

    const row = listLeadsPage(admin, {}, g.nowMs).rows[0];
    expect(row.stage).toBeNull();
    expect(row.ghlStageName).toBe('Attempt 2');
  });

  it('once confirmed, attempt leads are their own stage — not New, not Contacted', async () => {
    const c = await mappedClient([
      opp('fresh', 's-new', 20 * MIN),
      opp('tried', 's-new', 3 * HOUR),
      opp('talked', 's-contacted', DAY),
    ]);
    await pipelineGainsAttempts(c, [
      opp('fresh', 's-new', 20 * MIN),
      opp('tried', 's-a1', 2 * HOUR),
      opp('talked', 's-contacted', DAY),
      opp('tried-more', 's-a3', 5 * HOUR, { created: T0 - 4 * DAY }),
    ]);

    saveMapping(admin, c.id, {
      assignments: ['s-a1', 's-a2', 's-a3'].map((ghlStageId) => ({ ghlStageId, canonicalStage: 'attempting' })),
    }, g.nowMs);

    expect(getMapping(admin, c.id).complete).toBe(true);
    const page = listLeadsPage(admin, {}, g.nowMs);
    const byName = Object.fromEntries(page.rows.map((r) => [r.contactName.replace('Lead ', ''), r]));
    expect(byName.tried).toMatchObject({ stage: 'attempting', ghlStageName: 'Attempt 1' });
    expect(byName['tried-more']).toMatchObject({ stage: 'attempting', ghlStageName: 'Attempt 3' });
    expect(byName.fresh.stage).toBe('new');
    expect(page.stageSummary).toMatchObject({ new: 1, attempting: 2, contacted: 1, unmapped: 0 });

    // The overview column the manager looks at
    const row = getOverview(admin, 30, g.nowMs).clients[0];
    expect(row.byStage).toMatchObject({ new: 1, attempting: 2, contacted: 1 });
    expect(row.mappingComplete).toBe(true);
  });

  it('attempts are not "waiting for a first call" and do not touch the contact rate', async () => {
    const c = await mappedClient([opp('talked', 's-contacted', DAY), opp('quiet', 's-new', 3 * HOUR)]);
    await pipelineGainsAttempts(c, [
      opp('talked', 's-contacted', DAY),
      opp('quiet', 's-a2', 2 * HOUR), // was sitting in New for 3h; has since been attempted
    ]);
    saveMapping(admin, c.id, {
      assignments: ['s-a1', 's-a2', 's-a3'].map((ghlStageId) => ({ ghlStageId, canonicalStage: 'attempting' })),
    }, g.nowMs);

    const row = getOverview(admin, 30, g.nowMs).clients[0];
    expect(row.waitingCount).toBe(0); // nobody is un-called any more
    expect(row.flags.map((f) => f.key)).not.toContain('leads_waiting');
    // 2 leads, only the one that RESPONDED is a contact
    expect(row.rates.contact).toMatchObject({ num: 1, den: 2, pct: 50 });
    // …and with no clock configured they are not in "Needs a call" either
    expect(listLeadsPage(admin, { tab: 'needs_call' }, g.nowMs).total).toBe(0);
  });

  it('keeps the attempt progression in a lead\'s history', async () => {
    const c = await mappedClient([opp('x', 's-new', 3 * HOUR)]);
    saveMapping(admin, c.id, { assignments: [{ ghlStageId: 's-new', canonicalStage: 'new' }] }, g.nowMs);

    // New → Attempt 1 → Attempt 2 → responded, across three syncs
    g.setPipeline(c.loc, c.pipe, AFTER);
    repo.upsertStages(c.id, AFTER, new Map());
    repo.setMapping(c.id, ['s-a1', 's-a2', 's-a3'].map((ghlStageId) => ({ ghlStageId, canonicalStage: 'attempting' as const })), 'admin', isoAt(T0));

    const steps: [string, number][] = [['s-a1', 2 * HOUR], ['s-a2', HOUR], ['s-contacted', 10 * MIN]];
    for (const [stage, agoMs] of steps) {
      g.nowMs += 2 * HOUR;
      g.setOpps(c.loc, c.pipe, [{ id: 'x', stage, created: T0 - 3 * DAY, changed: g.nowMs - agoMs, contactName: 'Lead x' }]);
      await sync(c.id);
    }

    const id = listLeadsPage(admin, {}, g.nowMs).rows[0].id;
    const d = getLeadDetail(admin, id, g.nowMs);
    // Attempt 1 → Attempt 2 is one tracker stage, so it is one history step
    expect(d.history.map((h) => [h.from, h.to])).toEqual([[null, 'new'], ['new', 'attempting'], ['attempting', 'contacted']]);
    expect(d.stage).toBe('contacted');
    expect(d.ghlStageName).toBe('Contacted (Responded)');
  });

  it('puts overdue attempts in "Needs a call" once the agency gives Attempting a clock', async () => {
    const c = await mappedClient([opp('n', 's-new', 2 * HOUR), opp('t1', 's-new', 8 * HOUR), opp('t2', 's-new', 20 * MIN)]);
    await pipelineGainsAttempts(c, [
      opp('n', 's-new', 2 * HOUR), //  New, past its 5 minutes
      opp('t1', 's-a1', 6 * HOUR), //  attempted 6h ago
      opp('t2', 's-a2', 20 * MIN), //  attempted 20 min ago
    ]);
    saveMapping(admin, c.id, {
      assignments: ['s-a1', 's-a2', 's-a3'].map((ghlStageId) => ({ ghlStageId, canonicalStage: 'attempting' })),
    }, g.nowMs);

    updateSettings(admin, { standards: { attempting: { text: 'Try again within 4 hours', unit: 'hours', value: 4 } } }, g.nowMs);

    const due = listLeadsPage(admin, { tab: 'needs_call' }, g.nowMs);
    // New is always ahead of the other stages; t2 is still inside its 4 hours
    expect(names(due.rows)).toEqual(['n', 't1']);
    expect(due.rows[1]).toMatchObject({ stage: 'attempting', overdue: true });
  });

  it('the agency can still choose to fold attempts into New or Contacted — the mapping is theirs', async () => {
    const c = await mappedClient([opp('a', 's-new', HOUR)]);
    await pipelineGainsAttempts(c, [opp('a', 's-a1', 30 * MIN)]);
    saveMapping(admin, c.id, {
      assignments: ['s-a1', 's-a2', 's-a3'].map((ghlStageId) => ({ ghlStageId, canonicalStage: 'contacted' })),
    }, g.nowMs);
    expect(listLeadsPage(admin, {}, g.nowMs).rows[0].stage).toBe('contacted');
    expect(getMapping(admin, c.id).complete).toBe(true);
  });

  it('copying the mapping fills the new stages on every client with the same pipeline', async () => {
    const a = await mappedClient([opp('a', 's-new', HOUR)]);
    const b = await mappedClient([opp('b', 's-new', HOUR)]);
    await pipelineGainsAttempts(a, [opp('a', 's-a1', 30 * MIN)]);
    await pipelineGainsAttempts(b, [opp('b', 's-a3', 30 * MIN)]);

    // Confirm once, on A…
    saveMapping(admin, a.id, {
      assignments: ['s-a1', 's-a2', 's-a3'].map((ghlStageId) => ({ ghlStageId, canonicalStage: 'attempting' })),
    }, g.nowMs);
    expect(getMapping(admin, a.id).identicalClients.map((x) => x.id)).toEqual([b.id]);

    // …then copy: only B's three NEW stages are filled; its existing choices are not rewritten.
    const { copyMapping } = await import('@/lib/leadTracker/store');
    const r = copyMapping(admin, a.id, { targetClientIds: [b.id] }, g.nowMs);
    expect(r.copiedTo).toEqual([{ clientId: b.id, stages: 3 }]);
    expect(getMapping(admin, b.id).complete).toBe(true);
    expect(listLeadsPage(admin, { clientId: b.id }, g.nowMs).rows[0]).toMatchObject({ stage: 'attempting', ghlStageName: 'Attempt 3' });
  });
});
