import { updateRecord } from '@/lib/agent/data';
import { agentJson, agentRoute, idParam, jsonBody } from '@/lib/agent/route';

export const PATCH = agentRoute<{ id: string; callId: string }>(async (req, agent, { params }) =>
  agentJson(updateRecord(agent, 'call', idParam(params.id, 'client id'), idParam(params.callId, 'call id'), await jsonBody(req))));
