import { TrackerInputError, trackerRoute } from '@/lib/leadTracker/access';
import { ok, readJson } from '@/lib/leadTracker/http';
import { previewSetup, runSetup } from '@/lib/leadTracker/store';
import { parseSide } from '@/lib/side';

// GET shows what "set up every client" would do — nothing is changed.
// POST { confirm: true } does it: applies each client's stage SUGGESTIONS to the
// stages still unmapped, then starts a sync of every client. Admin only.
// ?side=av|alf (GET) / { side } (POST) limits it to that side's clients.
export const GET = trackerRoute('admin', async (req, actor) => ok(previewSetup(actor, parseSide(new URL(req.url).searchParams.get('side')) ?? undefined)));

export const POST = trackerRoute('admin', async (req, actor) => {
  const body = (await readJson(req)) as { confirm?: unknown; side?: unknown } | null;
  if (body?.confirm !== true) throw new TrackerInputError('Send { confirm: true } to apply.');
  return ok(await runSetup(actor, undefined, undefined, (typeof body.side === 'string' ? parseSide(body.side) : null) ?? undefined));
});
