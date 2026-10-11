import { TrackerInputError, trackerRoute } from '@/lib/leadTracker/access';
import { ok, readJson } from '@/lib/leadTracker/http';
import { syncAllInBackground, syncNow } from '@/lib/leadTracker/store';

// "Sync now". Team + admin. { clientId } syncs one client and waits for the
// result; { all: true } starts a pass over every client in the background and
// returns at once (the UI's catch-up when the timer seems not to be running).
export const POST = trackerRoute('view', async (req, actor) => {
  const body = (await readJson(req)) as { clientId?: unknown; all?: unknown } | null;
  if (body?.all === true) return ok(syncAllInBackground(actor));
  if (typeof body?.clientId !== 'number' || !Number.isInteger(body.clientId) || body.clientId < 1) {
    throw new TrackerInputError('Send { clientId } or { all: true }.');
  }
  return ok(await syncNow(actor, body.clientId));
});
