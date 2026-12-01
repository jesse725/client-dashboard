import { updateStages, readStages } from '@/lib/agent/stages';
import { agentJson, agentRoute, idParam, jsonBody } from '@/lib/agent/route';

type P = { id: string };

// The Lead Tracker's stage mapping: each GoHighLevel stage and what it means in the funnel.
export const GET = agentRoute<P>(async (_req, agent, { params }) =>
  agentJson(readStages(agent, idParam(params.id, 'client id'))));

// { "assignments": [{ "ghlStageId": "…", "canonicalStage": "booked" }] }
export const PATCH = agentRoute<P>(async (req, agent, { params }) =>
  agentJson(updateStages(agent, idParam(params.id, 'client id'), await jsonBody(req))));
