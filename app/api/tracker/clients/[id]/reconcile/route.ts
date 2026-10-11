import { trackerRoute } from '@/lib/leadTracker/access';
import { ok, parseId } from '@/lib/leadTracker/http';
import { reconcile } from '@/lib/leadTracker/store';

// GHL's own per-stage counts next to the tracker's — the pre-rollout check.
// Admin only.
export const GET = trackerRoute<{ id: string }>('admin', async (_req, actor, { params }) => {
  return ok(await reconcile(actor, parseId(params.id, 'client id')));
});
