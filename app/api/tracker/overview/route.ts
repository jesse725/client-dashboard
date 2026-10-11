import { trackerRoute } from '@/lib/leadTracker/access';
import { ok } from '@/lib/leadTracker/http';
import { DEFAULT_WINDOW, getOverview } from '@/lib/leadTracker/store';

// Client overview: one row per client — lead counts by stage, funnel rates,
// last sync and problem flags. Team + admin; never a client.
export const GET = trackerRoute('view', async (req, actor) => {
  const w = Number(new URL(req.url).searchParams.get('window'));
  return ok(getOverview(actor, Number.isFinite(w) && w > 0 ? w : DEFAULT_WINDOW));
});
