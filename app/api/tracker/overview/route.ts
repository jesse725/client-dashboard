import { trackerRoute } from '@/lib/leadTracker/access';
import { ok } from '@/lib/leadTracker/http';
import { DEFAULT_WINDOW, getOverview } from '@/lib/leadTracker/store';
import { parseSide } from '@/lib/side';

// Client overview: one row per client — lead counts by stage, funnel rates,
// last sync and problem flags. Team + admin; never a client.
export const GET = trackerRoute('view', async (req, actor) => {
  const sp = new URL(req.url).searchParams;
  const w = Number(sp.get('window'));
  // ?side=av|alf: only that side's clients (the two sides of Client Success)
  return ok(getOverview(actor, Number.isFinite(w) && w > 0 ? w : DEFAULT_WINDOW, undefined, parseSide(sp.get('side')) ?? undefined));
});
