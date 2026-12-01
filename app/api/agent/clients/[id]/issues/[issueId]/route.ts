import { updateRecord } from '@/lib/agent/data';
import { agentJson, agentRoute, idParam, jsonBody } from '@/lib/agent/route';

export const PATCH = agentRoute<{ id: string; issueId: string }>(async (req, agent, { params }) =>
  agentJson(updateRecord(agent, 'issue', idParam(params.id, 'client id'), idParam(params.issueId, 'issue id'), await jsonBody(req))));
