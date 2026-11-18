import { TrackerInputError, trackerRoute } from '@/lib/leadTracker/access';
import { ok, readJson } from '@/lib/leadTracker/http';
import { getAlerts, recheckAlerts } from '@/lib/leadTracker/store';
import { parseSide } from '@/lib/side';

// Clients whose Meta ad account has a billing (or account) problem right now —
// what the media buyer and CSM need to see. Team + admin; never a client.
// ?side=av|alf narrows it to that side of Client Success.
export const GET = trackerRoute('view', async (req, actor) => ok(getAlerts(actor, undefined, parseSide(new URL(req.url).searchParams.get('side')) ?? undefined)));

// { refresh: true } asks Meta again now (rate-limited to one pass a minute).
export const POST = trackerRoute('view', async (req, actor) => {
  const body = (await readJson(req)) as { refresh?: unknown; side?: unknown } | null;
  if (body?.refresh !== true) throw new TrackerInputError('Send { refresh: true }.');
  return ok(await recheckAlerts(actor, undefined, (typeof body.side === 'string' ? parseSide(body.side) : null) ?? undefined));
});
