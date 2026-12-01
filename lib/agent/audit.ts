// A record of every change made through the agent API: when, with which key, to which client, and
// each field's value before and after. API keys and tokens are never written here.

import { getDb } from '@/lib/db';
import type { AgentIdentity } from './keys';

export type Changes = Record<string, [unknown, unknown]>;

export interface AuditEntry {
  id: number;
  at: string;
  keyName: string;
  clientId: number | null;
  clientName: string | null;
  resource: string;
  changes: Changes;
}

const SHORT = 300;
const brief = (v: unknown) => (typeof v === 'string' && v.length > SHORT ? `${v.slice(0, SHORT)}… (${v.length} characters)` : v);

export function recordChange(
  agent: AgentIdentity,
  entry: { clientId: number; clientName: string; resource: string; changes: Changes; secrets?: ReadonlySet<string> },
): void {
  const changes: Changes = {};
  for (const [field, [before, after]] of Object.entries(entry.changes)) {
    changes[field] = entry.secrets?.has(field) ? ['(hidden)', after == null ? '(cleared)' : '(new value)'] : [brief(before), brief(after)];
  }
  getDb().prepare(
    'INSERT INTO agent_audit (at, key_id, key_name, client_id, client_name, resource, changes) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(new Date().toISOString(), agent.keyId, agent.name, entry.clientId, entry.clientName, entry.resource, JSON.stringify(changes));
}

export function recentChanges(limit = 50): AuditEntry[] {
  return (getDb().prepare(
    'SELECT id, at, key_name, client_id, client_name, resource, changes FROM agent_audit ORDER BY id DESC LIMIT ?',
  ).all(limit) as { id: number; at: string; key_name: string; client_id: number | null; client_name: string | null; resource: string; changes: string }[])
    .map((r) => ({
      id: r.id, at: r.at, keyName: r.key_name, clientId: r.client_id, clientName: r.client_name, resource: r.resource,
      changes: JSON.parse(r.changes) as Changes,
    }));
}
