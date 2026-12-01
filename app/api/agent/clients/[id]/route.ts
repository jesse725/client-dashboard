import { readClient, updateClient } from '@/lib/agent/data';
import { agentJson, agentRoute, idParam, jsonBody } from '@/lib/agent/route';

type P = { id: string };

// One client: every editable field, its call notes, issues and quotes.
export const GET = agentRoute<P>(async (_req, agent, { params }) =>
  agentJson(readClient(agent, idParam(params.id, 'client id'))));

// Change any of the client's editable fields: { "field": value, … } — all or nothing.
export const PATCH = agentRoute<P>(async (req, agent, { params }) =>
  agentJson(updateClient(agent, idParam(params.id, 'client id'), await jsonBody(req))));
