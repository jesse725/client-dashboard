import { updateRecord } from '@/lib/agent/data';
import { agentJson, agentRoute, idParam, jsonBody } from '@/lib/agent/route';

export const PATCH = agentRoute<{ id: string; quoteId: string }>(async (req, agent, { params }) =>
  agentJson(updateRecord(agent, 'quote', idParam(params.id, 'client id'), idParam(params.quoteId, 'quote id'), await jsonBody(req))));
