import { trackerRoute } from '@/lib/leadTracker/access';
import { ok, parseId } from '@/lib/leadTracker/http';
import { refreshMapping } from '@/lib/leadTracker/store';

// Re-fetch the client's stages from GoHighLevel (using its saved credentials).
// Admin only.
export const POST = trackerRoute<{ id: string }>('admin', async (_req, actor, { params }) => {
  return ok(await refreshMapping(actor, parseId(params.id, 'client id')));
});
