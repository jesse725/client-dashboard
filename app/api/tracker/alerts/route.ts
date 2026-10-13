import { TrackerInputError, trackerRoute } from '@/lib/leadTracker/access';
import { ok, readJson } from '@/lib/leadTracker/http';
import { getAlerts, recheckAlerts } from '@/lib/leadTracker/store';

// Clients whose Meta ad account has a billing (or account) problem right now —
// what the media buyer and CSM need to see. Team + admin; never a client.
export const GET = trackerRoute('view', async (_req, actor) => ok(getAlerts(actor)));

// { refresh: true } asks Meta again now (rate-limited to one pass a minute).
export const POST = trackerRoute('view', async (req, actor) => {
  const body = (await readJson(req)) as { refresh?: unknown } | null;
  if (body?.refresh !== true) throw new TrackerInputError('Send { refresh: true }.');
  return ok(await recheckAlerts(actor));
});
