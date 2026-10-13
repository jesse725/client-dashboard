import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb } from '@/lib/db';
import { runCycle, startBackgroundCycle, startScheduler, stopScheduler } from '@/lib/leadTracker/scheduler';
import * as repo from '@/lib/leadTracker/repo';
import { resetRuntimeForTests, runtime } from '@/lib/leadTracker/state';
import { billingRuntime, stopBillingMonitor } from '@/lib/metaBilling';
import { FakeGhl, STAGES, T0, addClient, isoAt, resetTrackerData } from './harness';

let g: FakeGhl;

function liveClient(opts: { name?: string } = {}) {
  const loc = `L-${Math.random().toString(36).slice(2, 6)}`;
  const pipe = `P-${Math.random().toString(36).slice(2, 6)}`;
  const id = addClient({ name: opts.name, locationId: loc, pipelineId: pipe });
  g.setPipeline(loc, pipe, STAGES);
  g.setOpps(loc, pipe, [{ id: `o-${id}`, stage: 's-new', created: T0 - 86_400_000 }]);
  return id;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeEach(() => {
  resetTrackerData();
  getDb().exec('DELETE FROM clients');
  resetRuntimeForTests();
  g = new FakeGhl();
});

afterEach(() => {
  stopScheduler();
  stopBillingMonitor();
  resetRuntimeForTests();
  vi.unstubAllEnvs();
});

describe('runCycle', () => {
  it('syncs every active client and reports it ran', async () => {
    const a = liveClient();
    const b = liveClient();
    addClient({ name: 'Churned', clientStatus: 'Churned' });
    expect(await runCycle('timer', g.deps)).toBe(true);
    expect(repo.getClientState(a)).toMatchObject({ syncStatus: 'ok' });
    expect(repo.getClientState(b)).toMatchObject({ syncStatus: 'ok' });
    expect(runtime().cycleRunning).toBe(false);
  });

  it('never overlaps itself', async () => {
    liveClient();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const slow = { ...g.deps, fetch: async (url: string, init: RequestInit) => { await gate; return g.deps.fetch(url, init); } };

    const first = runCycle('timer', slow);
    await wait(5);
    expect(runtime().cycleRunning).toBe(true);
    expect(await runCycle('timer', slow)).toBe(false); // refused while one is in progress
    expect(startBackgroundCycle('ui', slow)).toBe(false);

    release();
    await first;
    expect(runtime().cycleRunning).toBe(false);
  });

  it('settles runs a crashed process left "running"', async () => {
    const id = liveClient();
    repo.ensureClientState(id);
    repo.markAttempt(id, isoAt(T0 - 60_000));
    const runId = repo.startRun(id, 'timer', isoAt(T0 - 60_000));
    // …the process died here. Next boot:
    await runCycle('timer', g.deps);
    expect(repo.getRun(runId)).toMatchObject({ status: 'error', error: 'Interrupted by a restart' });
    // and the client's own sync that cycle then completed normally
    expect(repo.getClientState(id)).toMatchObject({ syncStatus: 'ok' });
  });

  it('trims old run history', async () => {
    const id = liveClient();
    const oldRun = repo.startRun(id, 'timer', isoAt(T0 - 30 * 86_400_000));
    repo.finishRun(oldRun, { nowIso: isoAt(T0 - 30 * 86_400_000), status: 'ok', fetched: 0, created: 0, updated: 0, stageChanges: 0, warning: null, error: null });
    await runCycle('timer', g.deps);
    expect(repo.getRun(oldRun)).toBeNull();
  });

  it('does not let a failure escape (an unhandled rejection would reach the process-wide handlers)', async () => {
    liveClient();
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const boom = { ...g.deps, now: () => { throw new Error('clock exploded'); } };
    await expect(runCycle('timer', boom)).resolves.toBeDefined();
    expect(runtime().cycleRunning).toBe(false);
    spy.mockRestore();
  });
});

describe('startScheduler', () => {
  it('runs a pass after the first delay, then again on the interval, and only starts once', async () => {
    const id = liveClient();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(startScheduler({ firstDelayMs: 10, intervalMs: 25, deps: g.deps })).toBe(true);
    expect(startScheduler({ firstDelayMs: 10, intervalMs: 25, deps: g.deps })).toBe(false);

    expect(repo.getClientState(id)).toBeNull(); // nothing at start-up
    await wait(200);
    expect(repo.getClientState(id)).toMatchObject({ syncStatus: 'ok' });
    const runs = getDb().prepare('SELECT COUNT(*) AS n FROM tracker_sync_runs WHERE client_id = ?').get(id) as { n: number };
    expect(runs.n).toBeGreaterThanOrEqual(2); // the interval fired more than once
    log.mockRestore();
  });

  it('stopScheduler halts it', async () => {
    const id = liveClient();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    startScheduler({ firstDelayMs: 40, intervalMs: 40, deps: g.deps });
    stopScheduler();
    await wait(120);
    expect(repo.getClientState(id)).toBeNull();
    expect(runtime().started).toBe(false);
    log.mockRestore();
  });

  it('keeps its state on globalThis so another copy of the module shares it', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    startScheduler({ firstDelayMs: 60_000, deps: g.deps });
    const shared = (globalThis as unknown as Record<symbol, { started: boolean }>)[Symbol.for('merova.leadTracker.runtime')];
    expect(shared.started).toBe(true);
    log.mockRestore();
  });
});

describe('instrumentation register()', () => {
  it('does nothing outside a production server, and never throws', async () => {
    const { register } = await import('@/instrumentation');
    vi.stubEnv('NEXT_RUNTIME', 'nodejs');
    vi.stubEnv('NODE_ENV', 'test');
    await expect(register()).resolves.toBeUndefined();
    expect(runtime().started).toBe(false);
  });

  it('does nothing during next build, on the edge runtime, or when switched off', async () => {
    const { register } = await import('@/instrumentation');
    vi.stubEnv('NODE_ENV', 'production');

    vi.stubEnv('NEXT_RUNTIME', 'nodejs');
    vi.stubEnv('NEXT_PHASE', 'phase-production-build');
    await register();
    expect(runtime().started).toBe(false);

    vi.stubEnv('NEXT_PHASE', '');
    vi.stubEnv('NEXT_RUNTIME', 'edge');
    await register();
    expect(runtime().started).toBe(false);

    vi.stubEnv('NEXT_RUNTIME', 'nodejs');
    vi.stubEnv('LEAD_TRACKER_SYNC', 'off');
    vi.stubEnv('META_BILLING_MONITOR', 'off');
    await register();
    expect(runtime().started).toBe(false);
    expect(billingRuntime().started).toBe(false);
  });

  it('the two background jobs have separate off switches', async () => {
    const { register } = await import('@/instrumentation');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('NEXT_RUNTIME', 'nodejs');
    vi.stubEnv('NEXT_PHASE', '');

    // Lead sync off, billing monitor on…
    vi.stubEnv('LEAD_TRACKER_SYNC', 'off');
    vi.stubEnv('META_BILLING_MONITOR', '');
    await register();
    expect(runtime().started).toBe(false);
    expect(billingRuntime().started).toBe(true);
    stopBillingMonitor();

    // …and the other way round.
    vi.stubEnv('LEAD_TRACKER_SYNC', '');
    vi.stubEnv('META_BILLING_MONITOR', 'off');
    await register();
    expect(runtime().started).toBe(true);
    expect(billingRuntime().started).toBe(false);
    log.mockRestore();
  });

  it('starts the timer on a production Node server — without waiting for a sync', async () => {
    const { register } = await import('@/instrumentation');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('NEXT_RUNTIME', 'nodejs');
    vi.stubEnv('NEXT_PHASE', '');
    vi.stubEnv('LEAD_TRACKER_SYNC', '');
    vi.stubEnv('META_BILLING_MONITOR', '');
    const t0 = Date.now();
    await register();
    expect(Date.now() - t0).toBeLessThan(1000); // returns immediately: no sync inside register()
    expect(runtime().started).toBe(true);
    expect(billingRuntime().started).toBe(true);
    log.mockRestore();
  });
});
