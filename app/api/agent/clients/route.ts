import { listClients } from '@/lib/agent/data';
import { agentJson, agentRoute } from '@/lib/agent/route';
import { parseSide } from '@/lib/side';

// Every client with all its editable fields. ?side=av|alf narrows it to one side of Client Success.
export const GET = agentRoute(async (req, agent) =>
  agentJson({ clients: listClients(agent, parseSide(new URL(req.url).searchParams.get('side'))) }));
