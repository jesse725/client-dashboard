import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb } from '@/lib/db';
import {
  PayrollEditError, addBonusLine, ensureCurrentPeriod, getHumanLaborForMonth, getPeriodWithTotal, getPeriodsForEmployee,
  recordPayment, removeBonusLine, restoreBonusLine, setPeriodBase, updateBonusLine,
} from '@/lib/payroll';
import { addClientTracking, getClientManagementSummary, syncClientManagementPay, updateClientTracking } from '@/lib/clientManagement';
import { addClient } from './leadTracker/harness';

// The CSM is paid a one-time bonus when a client launches and then a monthly management
// fee, for as long as the client is being managed. These pin down: nothing is paid for the
// month a client churned in (or after); an automatic line that is taken off a payout stays
// off; and a payout can be corrected by hand until it is paid.
//
// "Today" is Wed 28 Oct 2026 — a payout day, the one this was written for.

const TODAY = new Date('2026-10-28T12:00:00');
let csm: number;

const fee = (client: string, month: string) => `Client Management Fee — ${client} (${month})`;
const bonus = (client: string) => `Onboarding + Launch Bonus — ${client}`;

function newClient(name: string, over: { status?: string; churnedAt?: string | null } = {}) {
  const id = addClient({ name });
  if (over.status || over.churnedAt !== undefined) {
    getDb().prepare('UPDATE clients SET client_status = ?, churned_at = ? WHERE id = ?').run(over.status ?? 'Active', over.churnedAt ?? null, id);
  }
  return id;
}

// Tracks a client for the CSM, launched on `launchedAt` (the first 30-day fee then lands on a later payout).
function track(clientId: number, launchedAt: string | null) {
  const trackingId = addClientTracking(csm, clientId);
  if (launchedAt) updateClientTracking(trackingId, { launchedAt });
  return trackingId;
}

const current = () => getPeriodWithTotal(ensureCurrentPeriod(csm), { includeVoided: true })!;
const lines = () => current().bonusItems.map((b) => b.description);
const sync = () => syncClientManagementPay(csm);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(TODAY);
  const db = getDb();
  db.exec(`
    DELETE FROM pay_period_bonuses; DELETE FROM payment_records; DELETE FROM pay_periods;
    DELETE FROM employee_client_tracking; DELETE FROM employees; DELETE FROM clients;
  `);
  csm = Number(db.prepare(
    `INSERT INTO employees (name, role, email, base_amount_per_period, client_onboard_launch_bonus, client_management_monthly_fee)
     VALUES ('Mo', 'CSM', 'mo@example.test', 75, 100, 150)`,
  ).run().lastInsertRowid);
});
afterEach(() => vi.useRealTimers());

describe('the monthly fee and the launch bonus', () => {
  it('puts a client\'s fee on the payout it is due on', () => {
    track(newClient('Alpha AV'), '2026-08-28'); // 30 days later is 27 Sep, then 27 Oct → the 28 Oct payout
    sync();
    expect(lines()).toEqual([fee('Alpha AV', 'Oct 2026')]);
    expect(current().bonusItems[0]).toMatchObject({ amount: 150, added_by: 'system' });
    expect(current().totalAmount).toBe(75 + 150);
  });

  it('pays the launch bonus on the first payout on or after the launch date', () => {
    track(newClient('Bravo AV'), '2026-10-20');
    sync();
    expect(lines()).toEqual([bonus('Bravo AV')]);
  });

  it('writes each line once, however many times the page is opened', () => {
    track(newClient('Alpha AV'), '2026-08-28');
    sync(); sync(); sync();
    expect(lines()).toEqual([fee('Alpha AV', 'Oct 2026')]);
  });

  it('adds nothing for a client with no launch date yet', () => {
    track(newClient('No Date AV'), null);
    sync();
    expect(lines()).toEqual([]);
  });
});

describe('a client that has churned', () => {
  it('is not paid for the month it churned in — an unpaid fee line comes off the payout', () => {
    const id = newClient('Gone AV');
    track(id, '2026-08-28');
    sync(); // the line is there while the client is still active
    expect(lines()).toEqual([fee('Gone AV', 'Oct 2026')]);

    // The client is moved to Churned in Client Success on 12 Oct.
    getDb().prepare("UPDATE clients SET client_status = 'Churned', churned_at = '2026-10-12' WHERE id = ?").run(id);
    sync();

    expect(lines()).toEqual([]);
    expect(current().totalAmount).toBe(75);
    // …it is only marked removed, and says why
    expect(current().voidedItems).toHaveLength(1);
    expect(current().voidedItems![0]).toMatchObject({ description: fee('Gone AV', 'Oct 2026'), voided_by: 'system (client churned)' });
  });

  it('is not given the line in the first place when it was already churned', () => {
    track(newClient('Gone AV', { status: 'Churned', churnedAt: '2026-10-12' }), '2026-08-28');
    sync();
    expect(lines()).toEqual([]);
    expect(current().voidedItems ?? []).toEqual([]);
  });

  it('is still paid for the months before the one it churned in', () => {
    // churned in November: the October fee is for an earlier month, so it stands
    track(newClient('Late AV', { status: 'Churned', churnedAt: '2026-11-02' }), '2026-08-28');
    sync();
    expect(lines()).toEqual([fee('Late AV', 'Oct 2026')]);
  });

  it('uses the churn date set on the payroll row over Client Success', () => {
    const trackingId = track(newClient('Alpha AV'), '2026-08-28'); // Client Success says it is still active
    updateClientTracking(trackingId, { churnedAt: '2026-10-05' });
    sync();
    expect(lines()).toEqual([]);

    // clearing it hands the decision back to Client Success (active): the fee is due again
    updateClientTracking(trackingId, { churnedAt: null });
    sync();
    expect(lines()).toEqual([fee('Alpha AV', 'Oct 2026')]);
  });

  it('puts back a line that churn took off, once the churn no longer applies', () => {
    const trackingId = track(newClient('Alpha AV'), '2026-08-28');
    sync();
    expect(lines()).toEqual([fee('Alpha AV', 'Oct 2026')]);

    updateClientTracking(trackingId, { churnedAt: '2026-10-05' }); // typed by mistake…
    sync();
    expect(lines()).toEqual([]);
    updateClientTracking(trackingId, { churnedAt: null }); //          …and cleared again
    sync();
    expect(lines()).toEqual([fee('Alpha AV', 'Oct 2026')]);
    expect(current().voidedItems ?? []).toEqual([]);
    expect(current().totalAmount).toBe(75 + 150);
  });

  it('does not put back a line the owner removed by hand, churn or not', () => {
    const trackingId = track(newClient('Alpha AV'), '2026-08-28');
    sync();
    removeBonusLine(current().id, current().bonusItems[0].id, 'owner@example.test');
    updateClientTracking(trackingId, { churnedAt: '2026-10-05' });
    sync();
    updateClientTracking(trackingId, { churnedAt: null });
    sync();
    expect(lines()).toEqual([]);
    expect(current().voidedItems![0].voided_by).toBe('owner@example.test');
  });

  it('counts as churned from today when Client Success has no date on file', () => {
    track(newClient('Undated AV', { status: 'Churned', churnedAt: null }), '2026-08-28');
    sync();
    expect(lines()).toEqual([]);
    const row = getClientManagementSummary(csm)[0];
    expect(row).toMatchObject({ churned: true, churnedAt: null, churnSource: 'client' });
  });

  it('is paid again once it is back (no longer Churned, no date)', () => {
    const id = newClient('Back AV', { status: 'Churned', churnedAt: '2026-10-12' });
    track(id, '2026-08-28');
    sync();
    expect(lines()).toEqual([]);
    getDb().prepare("UPDATE clients SET client_status = 'Active', churned_at = NULL WHERE id = ?").run(id);
    sync();
    expect(getClientManagementSummary(csm)[0]).toMatchObject({ churned: false, churnSource: null });
    expect(lines()).toEqual([fee('Back AV', 'Oct 2026')]);
  });

  it('does not touch a payout that was already paid', () => {
    const id = newClient('Paid AV');
    track(id, '2026-08-28');
    sync();
    const period = current();
    recordPayment(period.id, { amount: period.totalAmount, method: 'bank_transfer', recordedBy: 'owner@example.test' });

    getDb().prepare("UPDATE clients SET client_status = 'Churned', churned_at = '2026-10-12' WHERE id = ?").run(id);
    sync();
    expect(lines()).toEqual([fee('Paid AV', 'Oct 2026')]); // history is never rewritten
  });

  it('leaves alone a line that was edited or restored by hand: paying it anyway is the owner\'s call', () => {
    const edited = newClient('Edited AV');
    const kept = newClient('Kept AV');
    track(edited, '2026-08-28');
    track(kept, '2026-08-28');
    sync();
    const period = current();
    const editedLine = period.bonusItems.find((b) => b.description === fee('Edited AV', 'Oct 2026'))!;
    updateBonusLine(period.id, editedLine.id, { amount: 100 }, 'owner@example.test');

    getDb().prepare("UPDATE clients SET client_status = 'Churned', churned_at = '2026-10-12'").run();
    sync();
    // Kept AV's untouched line came off; Edited AV's hand-edited one stayed
    expect(lines()).toEqual([fee('Edited AV', 'Oct 2026')]);
    expect(current().bonusItems[0].amount).toBe(100);

    // restoring the one that was taken off is also respected on the next page load
    restoreBonusLine(period.id, current().voidedItems![0].id, 'owner@example.test');
    sync();
    expect(lines().sort()).toEqual([fee('Edited AV', 'Oct 2026'), fee('Kept AV', 'Oct 2026')].sort());
  });

  it('is reported with its date, and shows no further fee coming', () => {
    track(newClient('Gone AV', { status: 'Churned', churnedAt: '2026-10-12' }), '2026-08-28');
    sync();
    expect(getClientManagementSummary(csm)[0]).toMatchObject({
      churned: true, churnedAt: '2026-10-12', churnSource: 'client', manualChurnedAt: null,
      clientChurnedAt: '2026-10-12', nextPaymentDate: null, totalEarned: 0,
    });
  });

  it('reports a date typed on the payroll row as the one in use', () => {
    const trackingId = track(newClient('Alpha AV', { status: 'Churned', churnedAt: '2026-10-12' }), '2026-08-28');
    updateClientTracking(trackingId, { churnedAt: '2026-10-20' });
    expect(getClientManagementSummary(csm)[0]).toMatchObject({ churnedAt: '2026-10-20', churnSource: 'manual', manualChurnedAt: '2026-10-20', clientChurnedAt: '2026-10-12' });
  });

  it('keeps paying for clients that have not churned', () => {
    track(newClient('Gone AV', { status: 'Churned', churnedAt: '2026-10-12' }), '2026-08-28');
    track(newClient('Staying AV'), '2026-08-28');
    sync();
    expect(lines()).toEqual([fee('Staying AV', 'Oct 2026')]);
    expect(current().totalAmount).toBe(75 + 150);
  });

  it('does not pay the launch bonus a second time or take it back because of a later churn', () => {
    track(newClient('Quick AV', { status: 'Churned', churnedAt: '2026-10-25' }), '2026-10-20');
    sync();
    expect(lines()).toEqual([bonus('Quick AV')]); // the bonus is for the launch work, already done
  });
});

describe('removing a line from a payout', () => {
  it('stays removed — the automatic line is not recreated on the next page load', () => {
    track(newClient('Alpha AV'), '2026-08-28');
    sync();
    const period = current();
    removeBonusLine(period.id, period.bonusItems[0].id, 'owner@example.test');
    expect(lines()).toEqual([]);

    sync(); sync();
    expect(lines()).toEqual([]);
    expect(current().voidedItems).toHaveLength(1);
    expect(current().voidedItems![0]).toMatchObject({ voided_by: 'owner@example.test' });
  });

  it('counts for nothing in the total, the employee\'s own view, or the Income Statement', () => {
    track(newClient('Alpha AV'), '2026-08-28');
    sync();
    const before = getHumanLaborForMonth('2026-10').total;
    const period = current();
    removeBonusLine(period.id, period.bonusItems[0].id, 'owner@example.test');

    expect(current().totalAmount).toBe(75);
    const own = getPeriodsForEmployee(csm)[0]; // what the employee sees: no removed lines at all
    expect(own.bonusItems).toEqual([]);
    expect(own.voidedItems).toBeUndefined();
    expect(own.totalAmount).toBe(75);
    expect(getHumanLaborForMonth('2026-10').total).toBe(before - 150);
  });

  it('can be restored, and the summary follows', () => {
    track(newClient('Alpha AV'), '2026-08-28');
    sync();
    const period = current();
    const line = period.bonusItems[0];
    removeBonusLine(period.id, line.id, 'owner@example.test');
    expect(getClientManagementSummary(csm)[0].totalEarned).toBe(0);

    restoreBonusLine(period.id, line.id, 'owner@example.test');
    expect(lines()).toEqual([fee('Alpha AV', 'Oct 2026')]);
    expect(getClientManagementSummary(csm)[0].totalEarned).toBe(150);
    sync();
    expect(lines()).toHaveLength(1);
  });

  it('works the same for a line somebody typed', () => {
    const period = current();
    addBonusLine(period.id, 'Referral bonus', 50, 'owner@example.test');
    const line = current().bonusItems[0];
    removeBonusLine(period.id, line.id, 'owner@example.test');
    expect(lines()).toEqual([]);
    expect(current().voidedItems!.map((b) => b.description)).toEqual(['Referral bonus']);
  });

  it('reports a removed launch bonus as removed, not as "queued"', () => {
    track(newClient('Bravo AV'), '2026-10-20');
    sync();
    const period = current();
    removeBonusLine(period.id, period.bonusItems[0].id, 'owner@example.test');
    sync();
    expect(getClientManagementSummary(csm)[0]).toMatchObject({ onboardLaunchBonusEarned: false, onboardLaunchBonusRemoved: true });
  });
});

describe('correcting a payout by hand', () => {
  it('changes a line\'s amount and keeps who added it and who changed it', () => {
    track(newClient('Alpha AV'), '2026-08-28');
    sync();
    const period = current();
    const line = period.bonusItems[0];
    updateBonusLine(period.id, line.id, { amount: '125.50' }, 'owner@example.test');
    const after = current().bonusItems[0];
    expect(after).toMatchObject({ amount: 125.5, added_by: 'system', edited_by: 'owner@example.test' });
    expect(current().totalAmount).toBe(75 + 125.5);

    sync(); // the page reload does not put the old amount back
    expect(current().bonusItems[0].amount).toBe(125.5);
    expect(lines()).toHaveLength(1);
  });

  it('lets the wording of a typed line change, but not of an automatic one', () => {
    track(newClient('Alpha AV'), '2026-08-28');
    sync();
    const period = current();
    addBonusLine(period.id, 'Referral bonus', 50, 'owner@example.test');
    const typed = current().bonusItems.find((b) => b.description === 'Referral bonus')!;
    const auto = current().bonusItems.find((b) => b.added_by === 'system')!;

    updateBonusLine(period.id, typed.id, { description: 'Referral — Acme' }, 'owner@example.test');
    expect(lines()).toContain('Referral — Acme');
    expect(() => updateBonusLine(period.id, auto.id, { description: 'Alpha fee' }, 'owner@example.test')).toThrow(/wording/);
    updateBonusLine(period.id, auto.id, { description: auto.description, amount: 140 }, 'owner@example.test'); // unchanged wording is fine
    expect(current().bonusItems.find((b) => b.id === auto.id)!.amount).toBe(140);
  });

  it('changes this payout\'s base without touching the employee\'s usual rate', () => {
    const period = current();
    setPeriodBase(period.id, 90);
    expect(current().base_amount).toBe(90);
    expect(current().totalAmount).toBe(90);
    expect(getDb().prepare('SELECT base_amount_per_period AS b FROM employees WHERE id = ?').get(csm)).toEqual({ b: 75 });
  });

  it('refuses nonsense', () => {
    const period = current();
    expect(() => setPeriodBase(period.id, 'abc')).toThrow(PayrollEditError);
    expect(() => setPeriodBase(period.id, '')).toThrow(PayrollEditError);
    expect(() => setPeriodBase(period.id, -5)).toThrow(/negative/);
    expect(() => addBonusLine(period.id, '   ', 10, 'x')).toThrow(/description/);
    expect(() => addBonusLine(period.id, 'Bonus', 'ten', 'x')).toThrow(/number/);
    expect(() => updateBonusLine(period.id, 999999, { amount: 1 }, 'x')).toThrow(/not found/i);
    expect(() => restoreBonusLine(period.id, 999999, 'x')).toThrow(PayrollEditError);
  });

  it('is closed once the payout is marked paid — undo it first', () => {
    track(newClient('Alpha AV'), '2026-08-28');
    sync();
    const period = current();
    recordPayment(period.id, { amount: period.totalAmount, method: 'wise', recordedBy: 'owner@example.test' });
    const line = current().bonusItems[0];

    for (const attempt of [
      () => setPeriodBase(period.id, 10),
      () => addBonusLine(period.id, 'Late bonus', 10, 'x'),
      () => updateBonusLine(period.id, line.id, { amount: 1 }, 'x'),
      () => removeBonusLine(period.id, line.id, 'x'),
    ]) {
      expect(attempt).toThrow(/already marked paid/);
    }
    expect(current().totalAmount).toBe(period.totalAmount);
  });
});
