import { listIssues, requireClient } from '@/lib/agent/data';
import { agentJson, agentRoute, idParam } from '@/lib/agent/route';

export const GET = agentRoute<{ id: string }>(async (_req, _agent, { params }) => {
  const id = idParam(params.id, 'client id');
  requireClient(id);
  return agentJson({ issues: listIssues(id) });
});
