// Next.js server-start hook (see node_modules/next/dist/docs, "instrumentation").
//
// register() runs once when the server starts and MUST finish before the server
// takes requests — a throw here aborts startup, which under this app's
// restart-on-failure policy is an outage. So: no database access, nothing
// awaited beyond a dynamic import, and everything wrapped.
//
// It only starts the Lead Tracker's background sync timer. The first pass runs
// ~45 s later, well after the health check has passed.
export async function register() {
  try {
    if (process.env.NEXT_RUNTIME !== 'nodejs') return;
    // `next build` also loads this file in some workers.
    if (process.env.NEXT_PHASE === 'phase-production-build') return;
    // Only the deployed server syncs on a timer; `next dev` (and its reloads) doesn't.
    if (process.env.NODE_ENV !== 'production') return;
    if (process.env.LEAD_TRACKER_SYNC === 'off') return;

    const { startScheduler } = await import('./lib/leadTracker/scheduler');
    startScheduler();
  } catch (e) {
    console.error('[leadTracker] background sync could not start:', e instanceof Error ? e.message : e);
  }
}
