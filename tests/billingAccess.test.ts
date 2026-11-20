import { beforeEach, describe, expect, it, vi } from 'vitest';
import { canManageBilling, canViewFinancials, requireFinancialAccess } from '@/lib/auth';
import { getDb } from '@/lib/db';
import { addClient } from './leadTracker/harness';

// "Billing access": an admin the owner switches it on for (Renz, say) can see and edit what clients
// pay — the retainer, and the MRR / lifetime value worked out from it. Nothing else opens for them:
// the Income Statement, Sales Tracker and Payroll stay with the owner. The billing dates and the ad
// spend were never restricted, so every admin edits those.

let currentSession: unknown = null;
vi.mock('next-auth', () => ({ getServerSession: vi.fn(async () => currentSession) }));

const OWNER = { user: { id: '1', role: 'admin', email: 'jesse@merovamedia.com' } };
const RENZ = { user: { id: '2', role: 'admin', email: 'renz@merovamedia.com' } };
const OTHER = { user: { id: '3', role: 'admin', email: 'other@merovamedia.com' } };

let renzId: number;
let otherId: number;
let clientId: number;
let facilityUserId: number;

const ctx = (id: number | string) => ({ params: Promise.resolve({ id: String(id) }) });
const send = (method: string, body?: unknown) => ({ method, headers: { 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
const retainerInDb = (id = clientId) => (getDb().prepare('SELECT retainer_price AS r FROM clients WHERE id = ?').get(id) as { r: number }).r;
const setAccess = (userId: number, on: boolean) => getDb().prepare('UPDATE users SET billing_access = ? WHERE id = ?').run(on ? 1 : 0, userId);

const clientRoute = () => import('@/app/api/clients/[id]/route');
const getClient = async (id = clientId) => (await clientRoute()).GET(new Request(`http://localhost/api/clients/${id}`) as never, ctx(id));
const patchClient = async (body: unknown, id = clientId) => (await clientRoute()).PATCH(new Request(`http://localhost/api/clients/${id}`, send('PATCH', body)) as never, ctx(id));
const patchUser = async (id: number | string, body: unknown) =>
  (await import('@/app/api/users/[id]/route')).PATCH(new Request(`http://localhost/api/users/${id}`, send('PATCH', body)) as never, ctx(id));

beforeEach(() => {
  const db = getDb();
  db.exec(`DELETE FROM clients; DELETE FROM users WHERE email NOT IN ('jesse@merovamedia.com');`);
  const addUser = (email: string, role: string, clientRef: number | null = null) =>
    Number(db.prepare('INSERT INTO users (email, password_hash, role, name, client_id) VALUES (?, ?, ?, ?, ?)').run(email, 'x', role, email.split('@')[0], clientRef).lastInsertRowid);
  renzId = addUser('renz@merovamedia.com', 'admin');
  otherId = addUser('other@merovamedia.com', 'admin');
  // No GoHighLevel connection, so nothing here ever reaches the network
  clientId = addClient({ name: 'Billing Test Client', locationId: null, pipelineId: null, apiKey: null });
  db.prepare('UPDATE clients SET retainer_price = 997, ad_spend = 100, daily_ad_spend = 10, months_paid = 3 WHERE id = ?').run(clientId);
  facilityUserId = addUser('facility@example.com', 'client', clientId);
  currentSession = RENZ;
});

describe('canManageBilling', () => {
  it('is the owner always, and nobody else until the owner switches it on', () => {
    expect(canManageBilling('jesse@merovamedia.com')).toBe(true);
    expect(canManageBilling('renz@merovamedia.com')).toBe(false);
    setAccess(renzId, true);
    expect(canManageBilling('renz@merovamedia.com')).toBe(true);
    expect(canManageBilling('other@merovamedia.com')).toBe(false);
  });

  it('is case-insensitive about the email, and false for anything it cannot place', () => {
    setAccess(renzId, true);
    expect(canManageBilling('  RENZ@MeroVaMedia.com ')).toBe(true);
    for (const e of [null, undefined, '', 'nobody@example.com']) expect(canManageBilling(e)).toBe(false);
  });

  it('stops the moment it is switched off — the session is never re-checked, the database is', () => {
    setAccess(renzId, true);
    expect(canManageBilling('renz@merovamedia.com')).toBe(true);
    setAccess(renzId, false);
    expect(canManageBilling('renz@merovamedia.com')).toBe(false);
  });

  it('is never given to a client login, even one with the flag set', () => {
    setAccess(facilityUserId, true);
    expect(canManageBilling('facility@example.com')).toBe(false);
  });

  it('opens none of the owner\'s other financial access', () => {
    setAccess(renzId, true);
    expect(canViewFinancials('renz@merovamedia.com')).toBe(false);
  });

  it('starts off for everyone — a user row made without saying so has no billing access', () => {
    const id = Number(getDb().prepare(`INSERT INTO users (email, password_hash, role, name) VALUES ('new@example.com', 'x', 'admin', 'New')`).run().lastInsertRowid);
    expect((getDb().prepare('SELECT billing_access AS b FROM users WHERE id = ?').get(id) as { b: number }).b).toBe(0);
  });
});

describe('who sees a client\'s retainer', () => {
  it('hides it from an admin without billing access, and says they cannot edit it', async () => {
    currentSession = OTHER;
    const c = await (await getClient()).json();
    expect(c.retainer_price).toBeNull();
    expect(c.can_edit_retainer).toBe(false);
  });

  it('shows it to an admin with billing access, and says they can edit it', async () => {
    setAccess(renzId, true);
    const c = await (await getClient()).json();
    expect(c.retainer_price).toBe(997);
    expect(c.can_edit_retainer).toBe(true);
  });

  it('shows it to the owner', async () => {
    currentSession = OWNER;
    expect(await (await getClient()).json()).toMatchObject({ retainer_price: 997, can_edit_retainer: true });
  });

  it('still shows a client its own retainer, with no edit flag', async () => {
    currentSession = { user: { id: String(facilityUserId), role: 'client', clientId: String(clientId), email: 'facility@example.com' } };
    const c = await (await getClient()).json();
    expect(c.retainer_price).toBe(997);
    expect(c).not.toHaveProperty('can_edit_retainer');
  });

  it('applies to the client list as well', async () => {
    const { GET } = await import('@/app/api/clients/route');
    currentSession = OTHER;
    expect((await (await GET()).json())[0].retainer_price).toBeNull();
    setAccess(renzId, true);
    currentSession = RENZ;
    expect((await (await GET()).json())[0].retainer_price).toBe(997);
  });

  it('applies to Client Success: the retainer, and the lifetime value worked out from it', async () => {
    const { GET } = await import('@/app/api/admin/overview/route');
    const row = async () => (await (await GET(new Request('http://localhost/api/admin/overview'))).json())[0];
    currentSession = OTHER;
    expect(await row()).toMatchObject({ retainer_price: null, total_payments_received: null });
    setAccess(renzId, true);
    currentSession = RENZ;
    expect(await row()).toMatchObject({ retainer_price: 997, total_payments_received: 2991 }); // 3 months paid × $997
  });
});

describe('who edits it', () => {
  const EDIT = { retainer_price: 1500, ad_spend: 250, daily_ad_spend: 40, date_billed: '2026-11-01', rebilling_date: '2026-12-01' };
  const row = () => getDb().prepare('SELECT retainer_price, ad_spend, daily_ad_spend, date_billed, rebilling_date FROM clients WHERE id = ?').get(clientId);

  it('lets an admin with billing access change the retainer, the billing dates and the ad spend', async () => {
    setAccess(renzId, true);
    const res = await patchClient(EDIT);
    expect(res.status).toBe(200);
    expect(row()).toEqual(EDIT);
    expect(await res.json()).toMatchObject({ retainer_price: 1500, can_edit_retainer: true });
  });

  it('lets every other admin change the billing dates and the ad spend — but not the retainer', async () => {
    currentSession = OTHER;
    const res = await patchClient(EDIT);
    expect(res.status).toBe(200);
    expect(row()).toEqual({ ...EDIT, retainer_price: 997 }); // the retainer is untouched
    // …and the saved row is not echoed back with it
    expect(await res.json()).toMatchObject({ retainer_price: null, can_edit_retainer: false, ad_spend: 250 });
  });

  it('refuses a retainer-only edit from an admin without billing access, changing nothing', async () => {
    currentSession = OTHER;
    expect((await patchClient({ retainer_price: 1 })).status).toBe(400);
    expect(retainerInDb()).toBe(997);
  });

  it('refuses it again as soon as the access is switched off', async () => {
    setAccess(renzId, true);
    expect((await patchClient({ retainer_price: 1200 })).status).toBe(200);
    setAccess(renzId, false);
    expect((await patchClient({ retainer_price: 5 })).status).toBe(400);
    expect(retainerInDb()).toBe(1200);
  });

  it('does not let a client change its own retainer', async () => {
    currentSession = { user: { id: String(facilityUserId), role: 'client', clientId: String(clientId), email: 'facility@example.com' } };
    expect((await patchClient({ retainer_price: 1 })).status).toBe(403);
    expect(retainerInDb()).toBe(997);
  });
});

describe('who can switch billing access on', () => {
  it('lets the owner, for an admin login — and shows it on the Users list', async () => {
    currentSession = OWNER;
    const res = await patchUser(renzId, { billing_access: true });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: renzId, billing_access: 1 });
    expect(canManageBilling('renz@merovamedia.com')).toBe(true);

    const { GET } = await import('@/app/api/users/route');
    const users: { email: string; billing_access: number; is_owner: boolean }[] = await (await GET()).json();
    expect(users.find((u) => u.email === 'renz@merovamedia.com')).toMatchObject({ billing_access: 1, is_owner: false });
    expect(users.find((u) => u.email === 'jesse@merovamedia.com')).toMatchObject({ is_owner: true });

    expect((await patchUser(renzId, { billing_access: false })).status).toBe(200);
    expect(canManageBilling('renz@merovamedia.com')).toBe(false);
  });

  it('does not let an admin with billing access pass it on or give it to themselves', async () => {
    setAccess(renzId, true);
    currentSession = RENZ;
    expect((await patchUser(otherId, { billing_access: true })).status).toBe(403);
    expect((await patchUser(renzId, { billing_access: false })).status).toBe(403);
    expect(canManageBilling('other@merovamedia.com')).toBe(false);
    expect(canManageBilling('renz@merovamedia.com')).toBe(true);
  });

  it('does not let any other admin, a client or a signed-out visitor', async () => {
    for (const session of [OTHER, { user: { id: '9', role: 'client', clientId: String(clientId), email: 'facility@example.com' } }, { user: { role: 'employee', employeeId: '1' } }, null]) {
      currentSession = session;
      expect((await patchUser(renzId, { billing_access: true })).status).toBe(403);
    }
    expect(canManageBilling('renz@merovamedia.com')).toBe(false);
  });

  it('gives it only to an admin login that exists, and only true or false', async () => {
    currentSession = OWNER;
    expect((await patchUser(facilityUserId, { billing_access: true })).status).toBe(400); // a client login
    expect((await patchUser(99999, { billing_access: true })).status).toBe(404);
    expect((await patchUser('abc', { billing_access: true })).status).toBe(400);
    expect((await patchUser(renzId, { billing_access: 'yes' })).status).toBe(400);
    expect((await patchUser(renzId, {})).status).toBe(400);
    expect(canManageBilling('renz@merovamedia.com')).toBe(false);
  });
});

describe('what billing access does not open', () => {
  it('leaves the Income Statement, Sales Tracker and Payroll with the owner', async () => {
    setAccess(renzId, true);
    currentSession = RENZ;
    expect((await requireFinancialAccess()).ok).toBe(false);
    expect((await (await import('@/app/api/admin/payroll/employees/route')).GET()).status).toBe(403);
    expect((await (await import('@/app/api/admin/income/summary/route')).GET()).status).toBe(403);
    expect((await (await import('@/app/api/admin/sales-roi/route')).GET()).status).toBe(403);
    currentSession = OWNER;
    expect((await requireFinancialAccess()).ok).toBe(true);
  });
});
