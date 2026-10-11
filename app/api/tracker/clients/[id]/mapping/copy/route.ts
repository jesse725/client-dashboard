import { trackerRoute } from '@/lib/leadTracker/access';
import { ok, parseId, readJson } from '@/lib/leadTracker/http';
import { copyMapping } from '@/lib/leadTracker/store';

// Copy this client's confirmed mapping to clients with identical stage names.
// Admin only.
export const POST = trackerRoute<{ id: string }>('admin', async (req, actor, { params }) => {
  return ok(copyMapping(actor, parseId(params.id, 'client id'), await readJson(req)));
});
