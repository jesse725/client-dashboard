import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb } from '@/lib/db';
import * as repo from '@/lib/leadTracker/repo';
import { CLIENT_FIELDS } from '@/lib/agent/fields';
import { addClient, resetTrackerData } from './leadTracker/harness';

// The agent API (/api/agent) that lets an AI agent such as Viktor read and edit client data the
// way an admin does — through a key only the owner can make or revoke, never reading an API key
// back, never changing a client's sign-in email, never creating or deleting, and recording every
// change.

let currentSession: unknown = null;
vi.mock('next-auth', () => ({ getServerSession: vi.fn(async () => currentSession) }));

const OWNER = { user: { id: '1', role: 'admin', email: 'jesse@merovamedia.com' } };
const BILLING_ADMIN = { user: { id: '2', role: 'admin', email: 'renz@merovamedia.com' } };

const GHL_KEY = 'pit-aaaaaaaa-bbbb-cccc-dddd-eeeeffff1234';
const META_TOKEN = 'EAAB' + 'q'.repeat(60) + '9876';

const keysRoute = () => import('@/app/api/agent-keys/route');
const keyRoute = () => import('@/app/api/agent-keys/[id]/route');

const ctx = (params: Record<string, string | number>) => ({ params: Promise.resolve(Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)]))) });

async function newKey(billing = false, name = 'Viktor'): Promise<{ key: string; id: number }> {
  const before = currentSession;
  currentSession = OWNER;
  const res = await (await keysRoute()).POST(new Request('http://localhost/api/agent-keys', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, billing_access: billing }),
  }) as never);
  currentSession = before;
  const body = await res.json();
  return { key: body.key, id: body.info.id };
}

type Handler = (req: Request, context?: unknown) => Promise<Response>;
async function call(modPath: string, method: 'GET' | 'PATCH', key: string | null, params: Record<string, string | number> = {}, body?: unknown, query = '') {
  const mod = (await agentModules[modPath]()) as Record<string, Handler>;
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (key) headers.authorization = `Bearer ${key}`;
  return mod[method](new Request(`http://localhost/api/agent/x${query}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }), ctx(params));
}

const agentModules: Record<string, () => Promise<unknown>> = {
  clients: () => import('@/app/api/agent/clients/route'),
  client: () => import('@/app/api/agent/clients/[id]/route'),
  calls: () => import('@/app/api/agent/clients/[id]/calls/route'),
  call: () => import('@/app/api/agent/clients/[id]/calls/[callId]/route'),
  issue: () => import('@/app/api/agent/clients/[id]/issues/[issueId]/route'),
  quote: () => import('@/app/api/agent/clients/[id]/quotes/[quoteId]/route'),
  stages: () => import('@/app/api/agent/clients/[id]/stages/route'),
  overview: () => import('@/app/api/agent/overview/route'),
};

let av: number;
let alf: number;

const row = (id = av) => getDb().prepare('SELECT * FROM clients WHERE id = ?').get(id) as Record<string, any>;
const audit = () => getDb().prepare('SELECT * FROM agent_audit ORDER BY id').all() as Record<string, any>[];

beforeEach(() => {
  resetTrackerData();
  const db = getDb();
  db.exec('DELETE FROM agent_audit; DELETE FROM agent_keys; DELETE FROM call_notes; DELETE FROM issues_solutions; DELETE FROM quotes; DELETE FROM clients;');
  db.prepare(`INSERT OR IGNORE INTO users (id, email, password_hash, role, name, billing_access) VALUES (2, 'renz@merovamedia.com', 'x', 'admin', 'Renz', 1)`).run();
  // No GoHighLevel connection, so nothing here reaches the network
  av = addClient({ name: 'Smart Wire AV', locationId: null, pipelineId: null, apiKey: null });
  alf = addClient({ name: 'Sunrise Memory Care', locationId: null, pipelineId: null, apiKey: null, vertical: 'alf' });
  db.prepare(`UPDATE clients SET retainer_price = 997, ghl_api_key = ?, meta_access_token = ?, share_token = 'share-secret-token', contact_email = 'owner@smartwire.test', client_status = 'Month 1', months_paid = 1 WHERE id = ?`).run(GHL_KEY, META_TOKEN, av);
  currentSession = null;
});

describe('keys', () => {
  it('are shown once and stored only as a hash', async () => {
    const { key } = await newKey();
    expect(key).toMatch(/^mm_agent_[A-Za-z0-9_-]{40,}$/);
    const stored = JSON.stringify(getDb().prepare('SELECT * FROM agent_keys').all());
    expect(stored).not.toContain(key);
    currentSession = OWNER;
    const listed = await (await (await keysRoute()).GET()).text();
    expect(listed).not.toContain(key);
    expect(listed).not.toContain((getDb().prepare('SELECT key_hash FROM agent_keys').get() as { key_hash: string }).key_hash);
    expect(JSON.parse(listed).keys[0]).toMatchObject({ name: 'Viktor', billing: false, revokedAt: null, prefix: key.slice(0, 13) });
  });

  it('can be made, listed and revoked by the owner only — not by an admin with billing access', async () => {
    const { id } = await newKey();
    for (const session of [BILLING_ADMIN, { user: { role: 'admin', email: 'x@y.z' } }, { user: { role: 'client', clientId: '1' } }, null]) {
      currentSession = session;
      expect((await (await keysRoute()).GET()).status).toBe(403);
      expect((await (await keysRoute()).POST(new Request('http://localhost/api/agent-keys', { method: 'POST', body: '{"name":"x"}' }) as never)).status).toBe(403);
      expect((await (await keyRoute()).DELETE(new Request('http://localhost', { method: 'DELETE' }), ctx({ id }) as never)).status).toBe(403);
    }
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM agent_keys WHERE revoked_at IS NULL').get()).toEqual({ n: 1 });
  });

  it('need a name', async () => {
    currentSession = OWNER;
    for (const body of ['{}', '{"name":"   "}', '{"name":"x","billing_access":"yes"}']) {
      expect((await (await keysRoute()).POST(new Request('http://localhost', { method: 'POST', body }) as never)).status).toBe(400);
    }
  });

  it('stop working the moment they are revoked', async () => {
    const { key, id } = await newKey();
    expect((await call('clients', 'GET', key)).status).toBe(200);
    currentSession = OWNER;
    expect((await (await keyRoute()).DELETE(new Request('http://localhost', { method: 'DELETE' }), ctx({ id }) as never)).status).toBe(200);
    expect((await (await keyRoute()).DELETE(new Request('http://localhost', { method: 'DELETE' }), ctx({ id }) as never)).status).toBe(404);
    currentSession = null;
    expect((await call('clients', 'GET', key)).status).toBe(401);
    expect((await call('client', 'PATCH', key, { id: av }, { name: 'Nope' })).status).toBe(401);
    expect(row().name).toBe('Smart Wire AV');
  });
});

describe('getting in', () => {
  it('needs a key: nothing, a wrong one and a signed-in admin\'s session are all refused', async () => {
    currentSession = OWNER;
    for (const key of [null, 'mm_agent_wrong', 'not-a-key']) {
      const res = await call('clients', 'GET', key);
      expect(res.status).toBe(401);
      expect(await res.text()).not.toContain('Smart Wire');
    }
  });

  it('records when the key was last used', async () => {
    const { key } = await newKey();
    await call('clients', 'GET', key);
    expect((getDb().prepare('SELECT last_used_at FROM agent_keys').get() as { last_used_at: string }).last_used_at).toBeTruthy();
  });
});

describe('reading', () => {
  it('shows every editable field of every client — API keys and tokens only as a masked ending', async () => {
    const { key } = await newKey();
    const res = await call('clients', 'GET', key);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const text = await res.text();
    expect(text).not.toContain(GHL_KEY);
    expect(text).not.toContain(META_TOKEN);
    expect(text).not.toContain('share-secret-token');
    const c = JSON.parse(text).clients.find((x: { id: number }) => x.id === av);
    for (const field of Object.keys(CLIENT_FIELDS)) expect(c, field).toHaveProperty(field);
    expect(c).toMatchObject({ ghl_api_key: '••••1234', meta_access_token: '••••9876', contact_email: 'owner@smartwire.test', vertical: 'av', has_share_link: true });
  });

  it('shows the retainer only to a key with billing access', async () => {
    const plain = await newKey(false);
    const money = await newKey(true, 'Viktor billing');
    expect((await (await call('client', 'GET', plain.key, { id: av })).json()).retainer_price).toBeNull();
    expect((await (await call('client', 'GET', money.key, { id: av })).json()).retainer_price).toBe(997);
    const seenPlain = (await (await call('overview', 'GET', plain.key)).json()).clients.find((c: { id: number }) => c.id === av);
    expect(seenPlain).toMatchObject({ retainer_price: null, total_payments_received: null });
    const seenMoney = (await (await call('overview', 'GET', money.key)).json()).clients.find((c: { id: number }) => c.id === av);
    expect(seenMoney).toMatchObject({ retainer_price: 997, total_payments_received: 997 });
  });

  it('narrows to one side of Client Success', async () => {
    const { key } = await newKey();
    const names = async (q: string) => (await (await call('clients', 'GET', key, {}, undefined, q)).json()).clients.map((c: { name: string }) => c.name);
    expect(await names('?side=alf')).toEqual(['Sunrise Memory Care']);
    expect(await names('?side=av')).toEqual(['Smart Wire AV']);
    expect(await names('')).toHaveLength(2);
  });

  it('never leaks a secret through the overview', async () => {
    const { key } = await newKey(true);
    const text = await (await call('overview', 'GET', key)).text();
    for (const secret of [GHL_KEY, META_TOKEN, 'share-secret-token']) expect(text).not.toContain(secret);
  });

  it('gives one client with its call notes, issues and quotes — and says when there is none', async () => {
    const db = getDb();
    db.prepare(`INSERT INTO call_notes (client_id, call_type, wins) VALUES (?, 'checkin', 'Big week')`).run(av);
    db.prepare(`INSERT INTO issues_solutions (client_id, issue) VALUES (?, 'Slow follow-up')`).run(av);
    db.prepare(`INSERT INTO quotes (client_id, customer_name, value) VALUES (?, 'The Lees', 12000)`).run(av);
    const { key } = await newKey();
    const c = await (await call('client', 'GET', key, { id: av })).json();
    expect(c.calls[0]).toMatchObject({ wins: 'Big week', issues_solutions: [] });
    expect(c.issues[0].issue).toBe('Slow follow-up');
    expect(c.quotes[0].customer_name).toBe('The Lees');
    expect((await call('client', 'GET', key, { id: 999999 })).status).toBe(404);
    expect((await call('client', 'GET', key, { id: 'abc' })).status).toBe(400);
    expect((await call('calls', 'GET', key, { id: 999999 })).status).toBe(404);
  });
});

describe('editing a client', () => {
  it('saves many fields at once, shows them, and records what changed', async () => {
    const { key } = await newKey();
    const res = await call('client', 'PATCH', key, { id: av }, {
      name: 'Smart Wire Systems', internal_notes: 'Called today', checkin_count: 3, testimonial_collected: true,
      ad_spend: 1500, daily_ad_spend: 55.5, rebilling_date: '2026-12-01', next_checkin: '2026-12-05T14:30', website_url: 'https://smartwire.test', vertical: 'alf',
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ name: 'Smart Wire Systems', checkin_count: 3, testimonial_collected: true, ad_spend: 1500, vertical: 'alf' });
    expect(row()).toMatchObject({ internal_notes: 'Called today', testimonial_collected: 1, daily_ad_spend: 55.5, rebilling_date: '2026-12-01' });
    const [entry] = audit();
    expect(entry).toMatchObject({ key_name: 'Viktor', client_id: av, client_name: 'Smart Wire Systems', resource: 'client' });
    expect(JSON.parse(entry.changes).ad_spend).toEqual([0, 1500]);
  });

  it('keeps payroll and income straight when the status moves, without re-dating a churn', async () => {
    const { key } = await newKey();
    await call('client', 'PATCH', key, { id: av }, { client_status: 'Month 2' });
    expect(row()).toMatchObject({ client_status: 'Month 2', months_paid: 2, churned_at: null });
    await call('client', 'PATCH', key, { id: av }, { client_status: 'Churned' });
    expect(row().churned_at).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(row().months_paid).toBe(2);
    getDb().prepare(`UPDATE clients SET churned_at = '2026-01-01' WHERE id = ?`).run(av);
    await call('client', 'PATCH', key, { id: av }, { client_status: 'Churned', internal_notes: 'still gone' });
    expect(row().churned_at).toBe('2026-01-01');
    await call('client', 'PATCH', key, { id: av }, { client_status: 'Active' });
    expect(row().churned_at).toBeNull();
  });

  it('saves nothing when any field is wrong, and says why', async () => {
    const { key } = await newKey();
    const res = await call('client', 'PATCH', key, { id: av }, { name: 'New Name', ad_spend: -5, start_date: '2026-02-30', website_url: 'javascript:alert(1)' });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe('Nothing was saved.');
    expect(body.details).toHaveLength(3);
    expect(row().name).toBe('Smart Wire AV');
    expect(audit()).toEqual([]);
  });

  it.each([
    [{ made_up: 1 }, /not a field/],
    [{ id: 5 }, /not a field/],
    [{ months_paid: 9 }, /not a field/],
    [{ share_token: 'x' }, /not a field/],
    [{ onboard_status: 'pending' }, /not a field/],
    [{ __proto__x: 1 }, /not a field/],
    [{ contact_email: 'someone@else.test' }, /sign-in/],
    [{ retainer_price: 5000 }, /billing access/],
    [{ name: '' }, /can't be empty/],
    [{ name: null }, /can't be empty/],
    [{ vertical: 'both' }, /must be one of/],
    [{ client_status: 'Month 9' }, /must be one of/],
    [{ testimonial_collected: 'yes' }, /true or false/],
    [{ checkin_count: 1.5 }, /whole number/],
    [{ ad_spend: '100' }, /number of dollars/],
    [{ rebilling_date: '12/01/2026' }, /date like/],
    [{ next_checkin: '2026-12-05' }, /date and time/],
    [{}, /at least one field/],
    [[1, 2], /JSON object/],
  ])('refuses %j', async (body, why) => {
    const { key } = await newKey();
    const res = await call('client', 'PATCH', key, { id: av }, body);
    expect(res.status).toBe(400);
    expect((await res.json()).details.join(' ')).toMatch(why);
    expect(row()).toMatchObject({ name: 'Smart Wire AV', retainer_price: 997, contact_email: 'owner@smartwire.test' });
  });

  it('changes the retainer only with billing access', async () => {
    const { key } = await newKey(true);
    expect((await call('client', 'PATCH', key, { id: av }, { retainer_price: 1200 })).status).toBe(200);
    expect(row().retainer_price).toBe(1200);
  });

  it('can set API keys and tokens but never reads or records them', async () => {
    const { key } = await newKey();
    const res = await call('client', 'PATCH', key, { id: av }, { ghl_api_key: ' pit-new-key-000011112222 ', meta_access_token: 'EAAB' + 'z'.repeat(40) + '5555\n', meta_ad_account_id: '123456' });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain('pit-new-key');
    expect(text).toContain('••••2222');
    expect(row()).toMatchObject({ ghl_api_key: 'pit-new-key-000011112222', meta_access_token: 'EAAB' + 'z'.repeat(40) + '5555', meta_ad_account_id: 'act_123456' });
    const recorded = JSON.stringify(audit());
    for (const secret of ['pit-new-key', 'zzzz', GHL_KEY, META_TOKEN]) expect(recorded).not.toContain(secret);
    expect(JSON.parse(audit()[0].changes).ghl_api_key).toEqual(['(hidden)', '(new value)']);
  });

  it('refuses a masked preview sent back as if it were the key', async () => {
    const { key } = await newKey();
    expect((await call('client', 'PATCH', key, { id: av }, { ghl_api_key: '••••1234' })).status).toBe(400);
    expect(row().ghl_api_key).toBe(GHL_KEY);
  });

  it('writes no record when nothing actually changes', async () => {
    const { key } = await newKey();
    expect((await call('client', 'PATCH', key, { id: av }, { name: 'Smart Wire AV' })).status).toBe(200);
    expect(audit()).toEqual([]);
  });

  it('answers 404 for a client that does not exist and 400 for a body that is not JSON', async () => {
    const { key } = await newKey();
    expect((await call('client', 'PATCH', key, { id: 999999 }, { name: 'x' })).status).toBe(404);
    const mod = await import('@/app/api/agent/clients/[id]/route');
    const res = await mod.PATCH(new Request('http://localhost', { method: 'PATCH', headers: { authorization: `Bearer ${key}` }, body: 'not json' }), ctx({ id: av }) as never);
    expect(res.status).toBe(400);
  });
});

describe('editing call notes, issues and quotes', () => {
  let callId: number; let issueId: number; let quoteId: number;
  beforeEach(() => {
    const db = getDb();
    callId = Number(db.prepare(`INSERT INTO call_notes (client_id, call_type) VALUES (?, 'checkin')`).run(av).lastInsertRowid);
    issueId = Number(db.prepare(`INSERT INTO issues_solutions (client_id, issue) VALUES (?, 'Slow follow-up')`).run(av).lastInsertRowid);
    quoteId = Number(db.prepare(`INSERT INTO quotes (client_id, customer_name, value) VALUES (?, 'The Lees', 12000)`).run(av).lastInsertRowid);
  });

  it('changes each, and records it', async () => {
    const { key } = await newKey();
    expect((await call('call', 'PATCH', key, { id: av, callId }, { wins: 'Closed two', client_sentiment: '😊 Happy', issues_solutions: [{ issue: 'a', solution: 'b' }] })).status).toBe(200);
    expect((await call('issue', 'PATCH', key, { id: av, issueId }, { status: 'resolved', solution: 'Added a texting step' })).status).toBe(200);
    expect((await call('quote', 'PATCH', key, { id: av, quoteId }, { status: 'closed', value: 14000 })).status).toBe(200);
    const db = getDb();
    expect(db.prepare('SELECT wins, client_sentiment, issues_solutions FROM call_notes WHERE id = ?').get(callId))
      .toEqual({ wins: 'Closed two', client_sentiment: '😊 Happy', issues_solutions: '[{"issue":"a","solution":"b"}]' });
    expect(db.prepare('SELECT status FROM issues_solutions WHERE id = ?').get(issueId)).toEqual({ status: 'resolved' });
    expect(db.prepare('SELECT status, value FROM quotes WHERE id = ?').get(quoteId)).toEqual({ status: 'closed', value: 14000 });
    expect(audit().map((a) => a.resource)).toEqual([`call #${callId}`, `issue #${issueId}`, `quote #${quoteId}`]);
  });

  it('only touches a record that belongs to that client', async () => {
    const { key } = await newKey();
    expect((await call('call', 'PATCH', key, { id: alf, callId }, { wins: 'x' })).status).toBe(404);
    expect((await call('issue', 'PATCH', key, { id: alf, issueId }, { status: 'resolved' })).status).toBe(404);
    expect((await call('quote', 'PATCH', key, { id: alf, quoteId }, { status: 'lost' })).status).toBe(404);
    expect(getDb().prepare('SELECT status FROM quotes WHERE id = ?').get(quoteId)).toEqual({ status: 'open' });
    expect(audit()).toEqual([]);
  });

  it('refuses bad values and fields that are not editable', async () => {
    const { key } = await newKey();
    for (const [mod, params, body] of [
      ['quote', { id: av, quoteId }, { status: 'won' }],
      ['quote', { id: av, quoteId }, { client_id: alf }],
      ['issue', { id: av, issueId }, { issue: '' }],
      ['call', { id: av, callId }, { call_type: 'sales' }],
      ['call', { id: av, callId }, { issues_solutions: 'text' }],
    ] as const) {
      expect((await call(mod, 'PATCH', key, params, body)).status, `${mod} ${JSON.stringify(body)}`).toBe(400);
    }
  });
});

describe('the Lead Tracker stage mapping', () => {
  beforeEach(() => {
    repo.ensureClientState(alf);
    repo.upsertStages(alf, [{ id: 'st-tour', name: 'Tour Booked', position: 0 }], new Map());
  });

  it('can be read and changed, recorded as the agent', async () => {
    const { key } = await newKey();
    expect((await (await call('stages', 'GET', key, { id: alf })).json()).stages[0]).toMatchObject({ name: 'Tour Booked', canonicalStage: null });
    const res = await call('stages', 'PATCH', key, { id: alf }, { assignments: [{ ghlStageId: 'st-tour', canonicalStage: 'booked' }] });
    expect(res.status).toBe(200);
    expect((await res.json()).stages[0]).toMatchObject({ canonicalStage: 'booked', confirmedBy: 'agent:Viktor' });
    expect(JSON.parse(audit()[0].changes)['Tour Booked']).toEqual([null, 'booked']);
  });

  it('refuses a stage meaning that does not exist, and a client that does not', async () => {
    const { key } = await newKey();
    expect((await call('stages', 'PATCH', key, { id: alf }, { assignments: [{ ghlStageId: 'st-tour', canonicalStage: 'maybe' }] })).status).toBe(400);
    expect((await call('stages', 'GET', key, { id: 999999 })).status).toBe(404);
    expect(audit()).toEqual([]);
  });
});

describe('the documentation', () => {
  it('is readable without a key, names every client field, and carries no data', async () => {
    const res = (await import('@/app/api/agent/docs/route')).GET();
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('text/markdown');
    const text = await res.text();
    for (const field of Object.keys(CLIENT_FIELDS)) expect(text, field).toContain(`| ${field} |`);
    expect(text).toContain('Authorization: Bearer');
    expect(text).not.toContain('Smart Wire');
    expect(text).not.toContain('EAAB');
  });
});

describe('structure', () => {
  const ROOT = join(__dirname, '..');
  const walk = (dir: string): string[] => readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith('route.ts') ? [p] : [];
  });
  const routes = walk(join(ROOT, 'app/api/agent')).filter((f) => !relative(ROOT, f).includes('agent/docs'));

  it('finds the routes', () => {
    expect(routes.length).toBeGreaterThanOrEqual(9);
  });

  it.each(routes.map((f) => [relative(ROOT, f), f]))('%s requires a key and can only read or edit', (_name, f) => {
    const src = readFileSync(f, 'utf8');
    expect(src).not.toMatch(/export\s+(async\s+)?function/);
    expect(src).not.toMatch(/export\s+const\s+(POST|PUT|DELETE)\b/);
    const exports = [...src.matchAll(/export\s+const\s+(GET|PATCH)\s*=\s*(\w+)/g)];
    expect(exports.length).toBeGreaterThan(0);
    for (const m of exports) expect(m[2]).toBe('agentRoute');
  });
});
