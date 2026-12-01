// The keys AI agents use for /api/agent. Only the owner makes or revokes them (app/api/agent-keys).
// A key is shown once, when it is made; the database keeps only its SHA-256 hash and a short prefix to
// recognise it by. Looked up on every request, so revoking it takes effect at once.

import { createHash, randomBytes } from 'node:crypto';
import { getDb } from '@/lib/db';

const KEY_START = 'mm_agent_';

export interface AgentIdentity {
  keyId: number;
  name: string;
  billing: boolean; // may read and change retainers
}

export interface AgentKeyInfo {
  id: number;
  name: string;
  prefix: string;
  billing: boolean;
  createdAt: string;
  createdBy: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

interface Row {
  id: number; name: string; key_prefix: string; billing_access: number; created_at: string;
  created_by: string; last_used_at: string | null; revoked_at: string | null;
}

const hashOf = (key: string) => createHash('sha256').update(key).digest('hex');

const info = (r: Row): AgentKeyInfo => ({
  id: r.id, name: r.name, prefix: r.key_prefix, billing: !!r.billing_access, createdAt: r.created_at,
  createdBy: r.created_by, lastUsedAt: r.last_used_at, revokedAt: r.revoked_at,
});

const COLUMNS = 'id, name, key_prefix, billing_access, created_at, created_by, last_used_at, revoked_at';

export function createAgentKey(input: { name: string; billing: boolean; by: string }): { key: string; info: AgentKeyInfo } {
  const key = KEY_START + randomBytes(32).toString('base64url');
  const db = getDb();
  const id = Number(db.prepare(
    'INSERT INTO agent_keys (name, key_hash, key_prefix, billing_access, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(input.name, hashOf(key), key.slice(0, KEY_START.length + 4), input.billing ? 1 : 0, new Date().toISOString(), input.by).lastInsertRowid);
  return { key, info: info(db.prepare(`SELECT ${COLUMNS} FROM agent_keys WHERE id = ?`).get(id) as Row) };
}

export function listAgentKeys(): AgentKeyInfo[] {
  return (getDb().prepare(`SELECT ${COLUMNS} FROM agent_keys ORDER BY revoked_at IS NOT NULL, id DESC`).all() as Row[]).map(info);
}

// false when there is no such key, or it was already revoked.
export function revokeAgentKey(id: number, by: string): boolean {
  return getDb().prepare('UPDATE agent_keys SET revoked_at = ?, revoked_by = ? WHERE id = ? AND revoked_at IS NULL')
    .run(new Date().toISOString(), by, id).changes > 0;
}

// The agent behind an "Authorization: Bearer <key>" header — null for a missing, wrong or revoked key.
export function authenticateAgent(authorization: string | null): AgentIdentity | null {
  const m = /^Bearer\s+(\S+)\s*$/i.exec(authorization ?? '');
  if (!m || !m[1].startsWith(KEY_START)) return null;
  const db = getDb();
  const r = db.prepare('SELECT id, name, billing_access FROM agent_keys WHERE key_hash = ? AND revoked_at IS NULL')
    .get(hashOf(m[1])) as { id: number; name: string; billing_access: number } | undefined;
  if (!r) return null;
  db.prepare('UPDATE agent_keys SET last_used_at = ? WHERE id = ?').run(new Date().toISOString(), r.id);
  return { keyId: r.id, name: r.name, billing: !!r.billing_access };
}
