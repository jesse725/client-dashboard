import { overview } from '@/lib/agent/data';
import { agentJson, agentRoute } from '@/lib/agent/route';
import { parseSide } from '@/lib/side';

// The Client Success table with its live GoHighLevel / Meta figures. ?side=av|alf, ?refresh=1.
export const GET = agentRoute(async (req, agent) => {
  const q = new URL(req.url).searchParams;
  return agentJson({ clients: await overview(agent, parseSide(q.get('side')), q.get('refresh') === '1') });
});
