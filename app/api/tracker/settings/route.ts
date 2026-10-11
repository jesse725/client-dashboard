import { trackerRoute } from '@/lib/leadTracker/access';
import { ok, readJson } from '@/lib/leadTracker/http';
import { getSettings, updateSettings } from '@/lib/leadTracker/store';

// Thresholds, target rates and call-back standards. Admin only.
export const GET = trackerRoute('admin', async (_req, actor) => ok(getSettings(actor)));

export const PUT = trackerRoute('admin', async (req, actor) => {
  return ok(updateSettings(actor, await readJson(req)));
});
