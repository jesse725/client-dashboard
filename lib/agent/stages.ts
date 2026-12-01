// The Lead Tracker's stage mapping, through the same store functions (and validation) the Lead
// Tracker page uses.

import { getDb } from '@/lib/db';
import { actorForAgent } from '@/lib/leadTracker/access';
import { getMapping, saveMapping } from '@/lib/leadTracker/store';
import type { MappingResponse } from '@/lib/leadTracker/types';
import { recordChange, Changes } from './audit';
import type { AgentIdentity } from './keys';

export function readStages(agent: AgentIdentity, clientId: number): MappingResponse {
  return getMapping(actorForAgent(agent.name), clientId);
}

export function updateStages(agent: AgentIdentity, clientId: number, body: unknown): MappingResponse {
  const actor = actorForAgent(agent.name);
  const meaning = (m: MappingResponse) => new Map(m.stages.map((s) => [s.ghlStageId, s]));
  return getDb().transaction(() => {
    const before = meaning(getMapping(actor, clientId));
    const after = saveMapping(actor, clientId, body); // validates every assignment, or saves nothing
    const changes: Changes = {};
    for (const s of after.stages) {
      const prev = before.get(s.ghlStageId)?.canonicalStage ?? null;
      if (prev !== s.canonicalStage) changes[s.name] = [prev, s.canonicalStage];
    }
    if (Object.keys(changes).length) {
      recordChange(agent, { clientId, clientName: after.client.name, resource: 'stage mapping', changes });
    }
    return after;
  })();
}
