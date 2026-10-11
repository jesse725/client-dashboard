import { trackerRoute } from '@/lib/leadTracker/access';
import { ok, parseId } from '@/lib/leadTracker/http';
import { getLeadDetail } from '@/lib/leadTracker/store';

// One lead with its stage history. Team + admin; never a client.
export const GET = trackerRoute<{ id: string }>('view', async (_req, actor, { params }) => {
  return ok(getLeadDetail(actor, parseId(params.id, 'lead id')));
});
