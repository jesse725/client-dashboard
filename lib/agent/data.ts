// Reading and changing client data for the agent API. Every read hides what the key may not see
// (secrets always, the retainer without billing access); every change is checked whole, saved in one
// transaction and recorded.

import { applyStatusEffects } from '@/lib/clientStatus';
import { getDb } from '@/lib/db';
import { cleanMetaToken, normalizeAdAccountId } from '@/lib/meta';
import { loadOverviewRows } from '@/lib/overviewRows';
import type { Side } from '@/lib/side';
import { Changes, recordChange } from './audit';
import { CALL_FIELDS, CLIENT_FIELDS, ISSUE_FIELDS, QUOTE_FIELDS, Specs, checkPatch, maskSecret } from './fields';
import type { AgentIdentity } from './keys';
import { AgentError } from './route';

type Row = Record<string, unknown>;

const SECRET_CLIENT_FIELDS = new Set(Object.entries(CLIENT_FIELDS).filter(([, s]) => s.secret).map(([n]) => n));

function clientRow(id: number): Row {
  const row = getDb().prepare('SELECT * FROM clients WHERE id = ?').get(id) as Row | undefined;
  if (!row) throw new AgentError(404, 'No client with that id.');
  return row;
}

export function presentClient(row: Row, agent: AgentIdentity): Row {
  const out: Row = {
    id: row.id, slug: row.slug, onboard_status: row.onboard_status, months_paid: row.months_paid,
    churned_at: row.churned_at, created_at: row.created_at, has_share_link: !!row.share_token,
  };
  for (const [name, spec] of Object.entries(CLIENT_FIELDS)) {
    if (spec.billing && !agent.billing) out[name] = null;
    else if (spec.secret) out[name] = maskSecret(row[name]);
    else if (spec.kind === 'bool') out[name] = !!row[name];
    else out[name] = row[name] ?? null;
  }
  return out;
}

export function listClients(agent: AgentIdentity, side: Side | null): Row[] {
  const rows = getDb().prepare(`SELECT * FROM clients${side ? ' WHERE vertical = ?' : ''} ORDER BY name COLLATE NOCASE`)
    .all(...(side ? [side] : [])) as Row[];
  return rows.map((r) => presentClient(r, agent));
}

const presentCall = (c: Row): Row => ({ ...c, issues_solutions: JSON.parse(String(c.issues_solutions || '[]')) });

export const listCalls = (clientId: number): Row[] =>
  (getDb().prepare('SELECT * FROM call_notes WHERE client_id = ? ORDER BY call_date DESC, id DESC').all(clientId) as Row[]).map(presentCall);
export const listIssues = (clientId: number): Row[] =>
  getDb().prepare('SELECT * FROM issues_solutions WHERE client_id = ? ORDER BY date DESC, id DESC').all(clientId) as Row[];
export const listQuotes = (clientId: number): Row[] =>
  getDb().prepare('SELECT * FROM quotes WHERE client_id = ? ORDER BY created_at DESC, id DESC').all(clientId) as Row[];

export function readClient(agent: AgentIdentity, id: number): Row {
  return { ...presentClient(clientRow(id), agent), calls: listCalls(id), issues: listIssues(id), quotes: listQuotes(id) };
}

export function requireClient(id: number): void {
  clientRow(id);
}

// Which fields really change (a value sent back unchanged is not a change).
function diff(before: Row, values: Row): Changes {
  const changes: Changes = {};
  for (const [name, next] of Object.entries(values)) {
    const prev = before[name] ?? null;
    if (prev !== next) changes[name] = [prev, next];
  }
  return changes;
}

function checked(body: unknown, specs: Specs, agent: AgentIdentity): Row {
  const result = checkPatch(body, specs, { billing: agent.billing });
  if (!result.ok) throw new AgentError(400, 'Nothing was saved.', result.errors);
  return result.values;
}

// column names come from the field list above, never from the request
function update(table: string, values: Row, where: string, ...ids: number[]): void {
  const names = Object.keys(values);
  getDb().prepare(`UPDATE ${table} SET ${names.map((n) => `${n} = ?`).join(', ')} WHERE ${where}`)
    .run(...names.map((n) => values[n] as string | number | null), ...ids);
}

export function updateClient(agent: AgentIdentity, id: number, body: unknown): Row {
  const values = checked(body, CLIENT_FIELDS, agent);
  // Pasted by hand: a stray space or line break in either one makes Meta answer "invalid token"
  if (typeof values.meta_access_token === 'string') values.meta_access_token = cleanMetaToken(values.meta_access_token);
  if (typeof values.meta_ad_account_id === 'string') values.meta_ad_account_id = normalizeAdAccountId(values.meta_ad_account_id);

  const db = getDb();
  db.transaction(() => {
    const before = clientRow(id);
    const changes = diff(before, values);
    if (Object.keys(changes).length === 0) return;
    update('clients', Object.fromEntries(Object.keys(changes).map((n) => [n, values[n]])), 'id = ?', id);
    // Only a real move: re-sending "Churned" must not re-date a churn (payroll reads that date).
    if (changes.client_status) applyStatusEffects(db, id, values.client_status as string);
    recordChange(agent, { clientId: id, clientName: String(clientRow(id).name), resource: 'client', changes, secrets: SECRET_CLIENT_FIELDS });
  })();
  return presentClient(clientRow(id), agent);
}

const RECORDS = {
  call: { table: 'call_notes', fields: CALL_FIELDS },
  issue: { table: 'issues_solutions', fields: ISSUE_FIELDS },
  quote: { table: 'quotes', fields: QUOTE_FIELDS },
} as const;

export type RecordKind = keyof typeof RECORDS;

// Change one call note, issue or quote — only if it belongs to that client.
export function updateRecord(agent: AgentIdentity, kind: RecordKind, clientId: number, recordId: number, body: unknown): Row {
  const { table, fields } = RECORDS[kind];
  const values = checked(body, fields, agent);
  const db = getDb();
  const read = () => db.prepare(`SELECT * FROM ${table} WHERE id = ? AND client_id = ?`).get(recordId, clientId) as Row | undefined;
  db.transaction(() => {
    const client = clientRow(clientId);
    const before = read();
    if (!before) throw new AgentError(404, `No ${kind} with that id for this client.`);
    const changes = diff(before, values);
    if (Object.keys(changes).length === 0) return;
    const next = Object.fromEntries(Object.keys(changes).map((n) => [n, values[n]]));
    update(table, next, 'id = ? AND client_id = ?', recordId, clientId);
    if (kind === 'call') db.prepare(`UPDATE call_notes SET updated_at = datetime('now') WHERE id = ?`).run(recordId);
    recordChange(agent, { clientId, clientName: String(client.name), resource: `${kind} #${recordId}`, changes });
  })();
  const saved = read()!;
  return kind === 'call' ? presentCall(saved) : saved;
}

// The Client Success table, as the page shows it, minus every secret (and money without billing access).
export async function overview(agent: AgentIdentity, side: Side | null, refresh: boolean): Promise<Row[]> {
  const rows = await loadOverviewRows({ side, refresh });
  return rows.map(({ meta_access_token: _m, ghl_api_key: g, share_token: s, ...row }) => ({
    ...row,
    has_ghl_key: !!g,
    has_share_link: !!s,
    ...(agent.billing ? {} : { retainer_price: null, total_payments_received: null }),
  }));
}
