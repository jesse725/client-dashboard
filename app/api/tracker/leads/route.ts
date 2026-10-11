import { trackerRoute } from '@/lib/leadTracker/access';
import { ok } from '@/lib/leadTracker/http';
import { listLeadsPage, parseLeadsParams } from '@/lib/leadTracker/store';

// Lead pool: server-paginated, filterable. Team + admin; never a client.
export const GET = trackerRoute('view', async (req, actor) => {
  const params = parseLeadsParams(new URL(req.url).searchParams);
  return ok(listLeadsPage(actor, params));
});
