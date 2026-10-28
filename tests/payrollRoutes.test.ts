import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb } from '@/lib/db';
import { ensureCurrentPeriod, getPeriodWithTotal, recordPayment } from '@/lib/payroll';
import { addClientTracking, syncClientManagementPay, updateClientTracking } from '@/lib/clientManagement';
import { addClient } from './leadTracker/harness';

// The payroll routes: only the owner may change a payout; a removed line stays removed
// across page loads; and what the employee sees leaves removed lines out entirely.
// "Today" is payout day, Wed 28 Oct 2026.

let currentSession: unknown = null;
vi.mock('next-auth', () => ({ getServerSession: vi.fn(async () => currentSession) }));

const OWNER = { user: { role: 'admin', email: 'jesse@merovamedia.com' } };
const OTHER_ADMIN = { user: { role: 'admin', email: 'someone@example.com' } };
let csm: number;
let trackingId: number;
let periodId: number;
const ctx = (id: number | string) => ({ params: Promise.resolve({ id: String(id) }) });
const json = (body: unknown) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const send = (method: string, body?: unknown) => ({ method, headers: { 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });

const bonus = () => import('@/app/api/admin/payroll/periods/[id]/bonus/route');
const periodRoute = () => import('@/app/api/admin/payroll/periods/[id]/route');
const trackingRoute = () => import('@/app/api/admin/payroll/employees/[id]/client-tracking/route');
const listRoute = () => import('@/app/api/admin/payroll/employees/route');
const employeeSelf = () => import('@/app/api/employee/payroll/route');

const lines = () => getPeriodWithTotal(periodId)!.bonusItems.map((b) => b.description);
const feeLine = () => getPeriodWithTotal(periodId, { includeVoided: true })!.bonusItems.find((b) => b.added_by === 'system')!;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-10-28T12:00:00'));
  currentSession = OWNER;
  const db = getDb();
  db.exec(`
    DELETE FROM pay_period_bonuses; DELETE FROM payment_records; DELETE FROM pay_periods;
    DELETE FROM employee_client_tracking; DELETE FROM employees; DELETE FROM clients;
  `);
  csm = Number(db.prepare(
    `INSERT INTO employees (name, role, email, base_amount_per_period, client_onboard_launch_bonus, client_management_monthly_fee)
     VALUES ('Mo', 'CSM', 'mo@example.test', 75, 100, 150)`,
  ).run().lastInsertRowid);
  const client = addClient({ name: 'Alpha AV' });
  trackingId = addClientTracking(csm, client);
  updateClientTracking(trackingId, { launchedAt: '2026-08-28' });
  syncClientManagementPay(csm);
  periodId = ensureCurrentPeriod(csm);
});

describe('who may change a payout', () => {
  it('is the owner only', async () => {
    const line = feeLine();
    for (const session of [OTHER_ADMIN, { user: { role: 'employee', employeeId: String(csm) } }, { user: { role: 'client', clientId: '1' } }, null]) {
      currentSession = session;
      const b = await bonus();
      const attempts = [
        await b.POST(new Request('http://x', json({ description: 'Bonus', amount: 5 })), ctx(periodId)),
        await b.PATCH(new Request(`http://x?bonusId=${line.id}`, send('PATCH', { amount: 1 })), ctx(periodId)),
        await b.DELETE(new Request(`http://x?bonusId=${line.id}`, send('DELETE')), ctx(periodId)),
        await (await periodRoute()).PATCH(new Request('http://x', send('PATCH', { baseAmount: 1 })), ctx(periodId)),
        await (await trackingRoute()).PATCH(new Request(`http://x?trackingId=${trackingId}`, send('PATCH', { churnedAt: '2026-10-01' })), ctx(csm)),
      ];
      expect(attempts.map((r) => r.status), JSON.stringify(session)).toEqual([403, 403, 403, 403, 403]);
    }
    expect(getPeriodWithTotal(periodId)!.totalAmount).toBe(75 + 150); // nothing changed
  });
});

describe('removing a line', () => {
  it('sticks across page loads and is reported back to the screen', async () => {
    const line = feeLine();
    const res = await (await bonus()).DELETE(new Request(`http://x?bonusId=${line.id}`, send('DELETE')), ctx(periodId));
    expect(res.status).toBe(200);
    const { period } = await res.json();
    expect(period.bonusItems).toEqual([]);
    expect(period.voidedItems.map((b: { description: string }) => b.description)).toEqual([line.description]);
    expect(period.totalAmount).toBe(75);

    // opening the payroll page runs the sync again — the line must not come back
    const list = await (await listRoute()).GET();
    const body = await list.json();
    expect(body.employees[0].currentPeriod.bonusItems).toEqual([]);
    expect(body.employees[0].currentPeriod.totalAmount).toBe(75);
    expect(lines()).toEqual([]);
  });

  it('can be undone from the screen', async () => {
    const line = feeLine();
    await (await bonus()).DELETE(new Request(`http://x?bonusId=${line.id}`, send('DELETE')), ctx(periodId));
    const res = await (await bonus()).PATCH(new Request(`http://x?bonusId=${line.id}`, send('PATCH', { restore: true })), ctx(periodId));
    expect(res.status).toBe(200);
    expect((await res.json()).period.bonusItems).toHaveLength(1);
    expect(lines()).toEqual([line.description]);
  });

  it('does not show up in what the employee sees', async () => {
    const line = feeLine();
    await (await bonus()).DELETE(new Request(`http://x?bonusId=${line.id}`, send('DELETE')), ctx(periodId));
    currentSession = { user: { role: 'employee', employeeId: String(csm), email: 'mo@example.test' } };
    const mine = await (await (await employeeSelf()).GET()).json();
    expect(mine.currentPeriod.bonusItems).toEqual([]);
    expect(mine.currentPeriod.voidedItems).toBeUndefined();
    expect(mine.currentPeriod.totalAmount).toBe(75);
  });
});

describe('correcting a payout', () => {
  it('changes a line\'s amount, and this payout\'s base', async () => {
    const line = feeLine();
    const a = await (await bonus()).PATCH(new Request(`http://x?bonusId=${line.id}`, send('PATCH', { amount: 125 })), ctx(periodId));
    expect((await a.json()).period.totalAmount).toBe(75 + 125);
    const b = await (await periodRoute()).PATCH(new Request('http://x', send('PATCH', { baseAmount: 90 })), ctx(periodId));
    expect((await b.json()).period.totalAmount).toBe(90 + 125);
    await (await listRoute()).GET(); // a page load changes neither
    expect(getPeriodWithTotal(periodId)!.totalAmount).toBe(90 + 125);
  });

  it('answers a mistake with a plain message, not a crash', async () => {
    const bad = await (await periodRoute()).PATCH(new Request('http://x', send('PATCH', { baseAmount: 'lots' })), ctx(periodId));
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toMatch(/number/);
    const missing = await (await bonus()).DELETE(new Request('http://x?bonusId=999999', send('DELETE')), ctx(periodId));
    expect(missing.status).toBe(404);
  });

  it('is closed once the payout is paid, and says how to open it', async () => {
    const period = getPeriodWithTotal(periodId)!;
    recordPayment(periodId, { amount: period.totalAmount, method: 'wise', recordedBy: 'owner' });
    const line = feeLine();
    const edit = await (await bonus()).PATCH(new Request(`http://x?bonusId=${line.id}`, send('PATCH', { amount: 1 })), ctx(periodId));
    expect(edit.status).toBe(409);
    expect((await edit.json()).error).toMatch(/Undo — Mark as Pending/);
    const remove = await (await bonus()).DELETE(new Request(`http://x?bonusId=${line.id}`, send('DELETE')), ctx(periodId));
    expect(remove.status).toBe(409);
    expect(getPeriodWithTotal(periodId)!.totalAmount).toBe(period.totalAmount);
  });
});

describe('a client that has churned', () => {
  it('is dated from the payroll screen, takes the unpaid fee off the payout, and is reported', async () => {
    const res = await (await trackingRoute()).PATCH(new Request(`http://x?trackingId=${trackingId}`, send('PATCH', { churnedAt: '2026-10-12' })), ctx(csm));
    expect(res.status).toBe(200);
    const row = (await res.json()).tracking[0];
    expect(row).toMatchObject({ churned: true, churnedAt: '2026-10-12', churnSource: 'manual', nextPaymentDate: null });
    expect(lines()).toEqual([]);
    expect(getPeriodWithTotal(periodId)!.totalAmount).toBe(75);
  });

  it('can be cleared, which brings the fee back', async () => {
    await (await trackingRoute()).PATCH(new Request(`http://x?trackingId=${trackingId}`, send('PATCH', { churnedAt: '2026-10-12' })), ctx(csm));
    const res = await (await trackingRoute()).PATCH(new Request(`http://x?trackingId=${trackingId}`, send('PATCH', { churnedAt: '' })), ctx(csm));
    expect((await res.json()).tracking[0]).toMatchObject({ churned: false, churnedAt: null });
    expect(lines()).toHaveLength(1);
  });

  it('turns away a date that is not a date', async () => {
    for (const bad of ['tomorrow', '12/10/2026', '2026-13-45x', '2026-13-45', '2026-02-30']) {
      const res = await (await trackingRoute()).PATCH(new Request(`http://x?trackingId=${trackingId}`, send('PATCH', { churnedAt: bad })), ctx(csm));
      expect(res.status, bad).toBe(400);
    }
    expect(getDb().prepare('SELECT churned_at FROM employee_client_tracking WHERE id = ?').get(trackingId)).toEqual({ churned_at: null });
  });

  it('is followed from Client Success when no date is typed', async () => {
    getDb().prepare("UPDATE clients SET client_status = 'Churned', churned_at = '2026-10-12'").run();
    const body = await (await (await listRoute()).GET()).json();
    expect(body.employees[0].clientTracking[0]).toMatchObject({ churned: true, churnedAt: '2026-10-12', churnSource: 'client', clientStatus: 'Churned' });
    expect(body.employees[0].currentPeriod.bonusItems).toEqual([]);
  });
});
