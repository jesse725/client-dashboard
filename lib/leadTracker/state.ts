// Process-wide runtime state for the tracker's background work.
//
// Kept on globalThis under a Symbol.for key rather than in module scope:
// Next compiles instrumentation.ts (where the timer starts) and the route
// handlers into separate bundles, so a plain module-level variable can exist
// twice in one process — two timers, or a "sync already running" flag that the
// other copy never sees. globalThis is the one thing they share.

export interface SyncOutcome {
  clientId: number;
  clientName: string;
  status: 'ok' | 'error';
  fetched: number;
  created: number;
  updated: number;
  stageChanges: number;
  tombstoned: number;
  warning: string | null;
  error: string | null;
  runId: number | null;
  finishedAt: string;
  // This call returned a run that was already in flight (or had just
  // finished) rather than starting a new one.
  reused?: boolean;
}

export interface TrackerRuntime {
  // One sync per client at a time; every trigger shares it.
  inflight: Map<number, Promise<SyncOutcome>>;
  lastFinished: Map<number, { at: number; outcome: SyncOutcome }>;
  // A whole-cohort pass is in progress.
  cycleRunning: boolean;
  lastCycleStartedAt: number | null;
  timer: ReturnType<typeof setTimeout> | null;
  started: boolean;
}

const KEY = Symbol.for('merova.leadTracker.runtime');

export function runtime(): TrackerRuntime {
  const g = globalThis as unknown as Record<symbol, TrackerRuntime | undefined>;
  let rt = g[KEY];
  if (!rt) {
    rt = {
      inflight: new Map(),
      lastFinished: new Map(),
      cycleRunning: false,
      lastCycleStartedAt: null,
      timer: null,
      started: false,
    };
    g[KEY] = rt;
  }
  return rt;
}

// Tests only: forget everything, including a running timer.
export function resetRuntimeForTests(): void {
  const rt = runtime();
  if (rt.timer) clearTimeout(rt.timer);
  rt.inflight.clear();
  rt.lastFinished.clear();
  rt.cycleRunning = false;
  rt.lastCycleStartedAt = null;
  rt.timer = null;
  rt.started = false;
}
