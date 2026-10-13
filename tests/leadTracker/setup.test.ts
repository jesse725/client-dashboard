import { beforeEach, describe, expect, it } from 'vitest';
import { getDb } from '@/lib/db';
import { actorFromSession } from '@/lib/leadTracker/access';
import * as repo from '@/lib/leadTracker/repo';
import { resetRuntimeForTests, runtime } from '@/lib/leadTracker/state';
import { getMapping, getOverview, listLeadsPage, previewSetup, runSetup } from '@/lib/leadTracker/store';
import { syncClient } from '@/lib/leadTracker/sync';
import { DAY, FakeGhl, FakeOpp, FakeStage, MIN, T0, addClient, isoAt, resetTrackerData } from './harness';

// The shared pipeline template after the Attempt stages were added, plus one odd
// stage no rule recognises (so there is something a person has to choose).
const TEMPLATE: FakeStage[] = [
  { id: 's-new', name: 'New Lead (Hot)', position: 0 },
  { id: 's-a1', name: 'Attempt 1', position: 1 },
  { id: 's-a2', name: 'Attempt 2', position: 2 },
  { id: 's-a3', name: 'Attempt 3', position: 3 },
  { id: 's-contacted', name: 'Contacted (Responded)', position: 4 },
  { id: 's-booked', name: 'Discovery Call Booked', position: 5 },
  { id: 's-dead', name: 'Dead leads (5+ calls no response)', position: 6 },
];
const ODD: FakeStage = { id: 's-odd', name: 'Zebra holding pen', position: 7 };

const admin = actorFromSession(
  { user: { role: 'admin', id: '1', email: 'admin@example.com' } },
  { adminUserExists: () => true, employeeIsActive: () => true },
)!;
const team = actorFromSession(
  { user: { role: 'employee', employeeId: '1', email: 'team@example.com' } },
  { adminUserExists: () => false, employeeIsActive: () => true },
)!;

let g: FakeGhl;

beforeEach(() => {
  resetTrackerData();
  getDb().exec('DELETE FROM clients');
  resetRuntimeForTests();
  g = new FakeGhl();
  g.nowMs = T0;
});

const opp = (id: string, stage: string, over: Partial<FakeOpp> = {}): FakeOpp => ({
  id, stage, created: T0 - 3 * DAY, changed: T0 - 2 * 60 * MIN, contactName: `Lead ${id}`, ...over,
});

// A client the way production has them right after the pipeline update: its
// stage list has been synced (so rows exist) but nothing has been confirmed yet.
async function synced(name: string, stages: FakeStage[], opps: FakeOpp[] = []) {
  const loc = `L-${Math.random().toString(36).slice(2, 7)}`;
  const pipe = `P-${Math.random().toString(36).slice(2, 7)}`;
  const id = addClient({ name, locationId: loc, pipelineId: pipe });
  g.setPipeline(loc, pipe, stages);
  g.setOpps(loc, pipe, opps);
  await syncClient(id, { trigger: 'timer', deps: g.deps });
  return { id, loc, pipe };
}

async function idle() {
  // runSetup starts a background pass; let it finish before the next test.
  for (let i = 0; i < 100 && (runtime().cycleRunning || runtime().inflight.size > 0); i++) await new Promise((r) => setTimeout(r, 10));
}

describe('previewSetup', () => {
  it('groups clients whose situation is identical, so seventeen clients read as one decision', async () => {
    await synced('Alpha AV', TEMPLATE);
    await synced('Bravo AV', TEMPLATE);
    await synced('Charlie AV', [...TEMPLATE, ODD]);

    const p = previewSetup(admin);
    expect(p.clientsToSetUp).toBe(3);
    expect(p.groups).toHaveLength(2);

    const big = p.groups[0];
    expect(big.clients.map((c) => c.name).sort()).toEqual(['Alpha AV', 'Bravo AV']);
    expect(big.needsChoice).toEqual([]);
    expect(big.willMap).toEqual(expect.arrayContaining([
      { stage: 'Attempt 1', as: 'Attempting' },
      { stage: 'Attempt 2', as: 'Attempting' },
      { stage: 'Attempt 3', as: 'Attempting' },
      { stage: 'Contacted (Responded)', as: 'Contacted' },
      { stage: 'Dead leads (5+ calls no response)', as: 'Dead' },
    ]));

    const odd = p.groups[1];
    expect(odd.clients.map((c) => c.name)).toEqual(['Charlie AV']);
    expect(odd.needsChoice).toEqual(['Zebra holding pen']);
    expect(p.stagesNeedingChoice).toBe(1);
  });

  it('changes nothing', async () => {
    const c = await synced('Alpha AV', TEMPLATE);
    const before = JSON.stringify(repo.listStageMap(c.id));
    previewSetup(admin);
    expect(JSON.stringify(repo.listStageMap(c.id))).toBe(before);
  });

  it('skips clients that are already fully mapped, and lists those with no stages yet', async () => {
    const done = await synced('Done AV', TEMPLATE);
    repo.setMapping(done.id, repo.listStageMap(done.id).map((s) => ({ ghlStageId: s.ghlStageId, canonicalStage: 'contacted' as const })), 'admin', isoAt(T0));
    addClient({ name: 'Never Synced AV' }); // active client, but no stage list has ever been fetched

    const p = previewSetup(admin);
    expect(p.clientsToSetUp).toBe(0);
    expect(p.noStagesYet.map((c) => c.name)).toEqual(['Never Synced AV']);
  });

  it('is for admins only', () => {
    expect(() => previewSetup(team)).toThrow();
    expect(() => previewSetup(null)).toThrow();
  });
});

describe('runSetup', () => {
  it('maps every suggestion, gives the leads their stages, and starts a sync', async () => {
    const a = await synced('Alpha AV', TEMPLATE, [opp('x', 's-a2'), opp('y', 's-contacted')]);
    const b = await synced('Bravo AV', TEMPLATE, [opp('z', 's-new')]);
    // Before: everything is Unmapped
    expect(listLeadsPage(admin, { clientId: a.id }, T0).rows.every((r) => r.stage === null)).toBe(true);

    const r = await runSetup(admin, T0, g.deps);
    await idle();

    expect(r.errors).toEqual([]);
    expect(r.mapped.map((m) => m.clientName).sort()).toEqual(['Alpha AV', 'Bravo AV']);
    expect(r.mapped.every((m) => m.stages === TEMPLATE.length)).toBe(true);
    expect(r.syncStarted).toBe(true);

    expect(getMapping(admin, a.id).complete).toBe(true);
    expect(getMapping(admin, b.id).complete).toBe(true);
    const rows = Object.fromEntries(listLeadsPage(admin, { clientId: a.id }, T0).rows.map((x) => [x.contactName, x]));
    expect(rows['Lead x']).toMatchObject({ stage: 'attempting', ghlStageName: 'Attempt 2' });
    expect(rows['Lead y']).toMatchObject({ stage: 'contacted' });
    // mapping is recorded as a person's action, not as the system's
    expect(repo.listStageMap(a.id)[0].confirmedBy).toBe('admin@example.com');
    // …and nobody is flagged "Needs mapping" any more
    expect(getOverview(admin, 30, T0).clients.flatMap((c) => c.flags.map((f) => f.key))).not.toContain('needs_mapping');
  });

  it('never changes a stage an admin already mapped, and leaves unsuggested ones for a person', async () => {
    const c = await synced('Alpha AV', [...TEMPLATE, ODD]);
    // The admin deliberately decided Contacted (Responded) means Booked for this client.
    repo.setMapping(c.id, [{ ghlStageId: 's-contacted', canonicalStage: 'booked' }], 'admin', isoAt(T0));

    const r = await runSetup(admin, T0, g.deps);
    await idle();

    const map = Object.fromEntries(repo.listStageMap(c.id).map((s) => [s.ghlStageId, s.canonicalStage]));
    expect(map['s-contacted']).toBe('booked'); //   untouched
    expect(map['s-a1']).toBe('attempting'); //       filled from the suggestion
    expect(map['s-odd']).toBeNull(); //              no suggestion: left alone
    expect(r.needsChoice).toEqual([{ clientId: c.id, clientName: 'Alpha AV', stages: ['Zebra holding pen'] }]);
    expect(getMapping(admin, c.id).complete).toBe(false); // still honestly "needs mapping"
  });

  it('fetches the stage list first for a client that never had one, and reports one it cannot', async () => {
    const ok = addClient({ name: 'Fresh AV', locationId: 'L-fresh', pipelineId: 'P-fresh' });
    g.setPipeline('L-fresh', 'P-fresh', TEMPLATE);
    const broken = addClient({ name: 'Broken AV', locationId: 'L-broken', pipelineId: 'P-broken' });
    g.failures.push({ match: /locationId=L-broken/, status: 401 });
    const none = addClient({ name: 'No Pipeline AV', pipelineId: null });

    const r = await runSetup(admin, T0, g.deps);
    await idle();

    expect(r.mapped).toEqual([{ clientId: ok, clientName: 'Fresh AV', stages: TEMPLATE.length }]);
    expect(r.errors.map((e) => e.clientName).sort()).toEqual(['Broken AV', 'No Pipeline AV']);
    expect(r.errors.find((e) => e.clientId === broken)!.error).toMatch(/rejected the API key/i);
    expect(r.errors.find((e) => e.clientId === none)!.error).toMatch(/pipeline/i);
    // the good client was not held up by the bad ones
    expect(getMapping(admin, ok).complete).toBe(true);
  });

  it('only ever READS from GoHighLevel', async () => {
    await synced('Alpha AV', TEMPLATE, [opp('x', 's-a1')]);
    g.calls.length = 0;
    g.nowMs += 60_000; // past the 30 s manual-sync cooldown, as it would be in real use
    await runSetup(admin, g.nowMs, g.deps);
    await idle();
    expect(g.calls.length).toBeGreaterThan(0); // the follow-up sync
    expect([...g.methods]).toEqual(['GET']);
  });

  it('refuses anyone who is not an admin', async () => {
    await synced('Alpha AV', TEMPLATE);
    await expect(runSetup(team, T0, g.deps)).rejects.toThrow();
    await expect(runSetup(null, T0, g.deps)).rejects.toThrow();
    expect(repo.listStageMap(repo.listSyncCohortIds()[0]).every((s) => s.canonicalStage === null)).toBe(true);
  });

  it('is safe to run again: the second run has nothing left to do', async () => {
    await synced('Alpha AV', TEMPLATE);
    await runSetup(admin, T0, g.deps);
    await idle();
    const again = await runSetup(admin, T0 + MIN, g.deps);
    await idle();
    expect(again.mapped).toEqual([]);
    expect(previewSetup(admin).clientsToSetUp).toBe(0);
  });
});
