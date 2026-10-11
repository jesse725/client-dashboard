// Background sync for the Lead Tracker.
//
// The repo has no job mechanism (its convention is lazy work-on-read), so this
// is the smallest standard one: a self-rescheduling timer started once, from
// instrumentation.ts, in the long-lived `next start` process. It is a
// recursive setTimeout — not setInterval — so a slow cycle can never overlap
// the next one, and the timer is unref'd so it can never keep a process alive.
//
// All state is on globalThis (state.ts): instrumentation and the route handlers
// are separate bundles and may each hold their own copy of this module.

import { GhlSourceDeps } from './ghlSource';
import * as repo from './repo';
import { sanitizeError } from './sanitize';
import { runtime } from './state';
import { SyncTrigger, syncAllClients } from './sync';

export const CYCLE_INTERVAL_MS = 5 * 60_000;
// Don't start syncing the instant the server boots — leave the health check
// and the first requests alone.
export const FIRST_CYCLE_DELAY_MS = 45_000;
const RUN_RETENTION_MS = 14 * 86_400_000;

// One pass over every active client. Returns false (and does nothing) if a
// pass is already running.
export async function runCycle(
  trigger: SyncTrigger,
  deps?: GhlSourceDeps,
): Promise<boolean> {
  const rt = runtime();
  if (rt.cycleRunning) return false;
  rt.cycleRunning = true;
  // Everything after the flag is set is inside the try/finally: anything that
  // throws between here and the end must still release it, or the scheduler
  // would be wedged until the process restarts.
  try {
    const startedMs = (deps?.now ?? Date.now)();
    rt.lastCycleStartedAt = startedMs;
    const nowIso = new Date(startedMs).toISOString();
    repo.pruneRuns(new Date(startedMs - RUN_RETENTION_MS).toISOString());
    // Anything still marked running is a leftover from a previous process.
    // Only safe to settle when this pass is the only thing running.
    if (rt.inflight.size === 0) repo.interruptStaleRuns(nowIso);
    await syncAllClients({ trigger, deps });
    return true;
  } catch (e) {
    // Never let a failed pass escape into the process-wide handlers.
    console.error(`[leadTracker] sync pass failed: ${sanitizeError(e)}`);
    return true;
  } finally {
    rt.cycleRunning = false;
  }
}

// Kick a pass off without waiting for it (the UI's stale-data catch-up).
// Returns whether a new pass was actually started.
export function startBackgroundCycle(trigger: SyncTrigger, deps?: GhlSourceDeps): boolean {
  const rt = runtime();
  if (rt.cycleRunning) return false;
  void runCycle(trigger, deps);
  return true;
}

export function startScheduler(opts: { firstDelayMs?: number; intervalMs?: number; deps?: GhlSourceDeps } = {}): boolean {
  const rt = runtime();
  if (rt.started) return false;
  rt.started = true;

  const interval = opts.intervalMs ?? CYCLE_INTERVAL_MS;
  const schedule = (delay: number) => {
    if (!rt.started) return;
    const t = setTimeout(async () => {
      try {
        await runCycle('timer', opts.deps);
      } finally {
        schedule(interval);
      }
    }, delay);
    // A pending timer must never be the reason a process stays alive.
    if (typeof t === 'object' && t && 'unref' in t) (t as { unref: () => void }).unref();
    rt.timer = t;
  };

  schedule(opts.firstDelayMs ?? FIRST_CYCLE_DELAY_MS);
  console.log(`[leadTracker] background sync scheduled (first pass in ${Math.round((opts.firstDelayMs ?? FIRST_CYCLE_DELAY_MS) / 1000)}s, then every ${Math.round(interval / 60_000)} min)`);
  return true;
}

export function stopScheduler(): void {
  const rt = runtime();
  rt.started = false;
  if (rt.timer) clearTimeout(rt.timer);
  rt.timer = null;
}
