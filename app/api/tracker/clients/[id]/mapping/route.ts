import { trackerRoute } from '@/lib/leadTracker/access';
import { ok, parseId, readJson } from '@/lib/leadTracker/http';
import { getMapping, saveMapping } from '@/lib/leadTracker/store';

// A client's GoHighLevel stages and what each means in the tracker. Admin only.
export const GET = trackerRoute<{ id: string }>('admin', async (_req, actor, { params }) => {
  return ok(getMapping(actor, parseId(params.id, 'client id')));
});

export const PUT = trackerRoute<{ id: string }>('admin', async (req, actor, { params }) => {
  return ok(saveMapping(actor, parseId(params.id, 'client id'), await readJson(req)));
});
