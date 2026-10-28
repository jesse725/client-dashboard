import { getDb } from './db';
import type { Employee, PayPeriodBonus, PayPeriodWithTotal, PaymentMethod } from '@/types';
import { PAYMENT_METHODS } from './payroll-constants';

export { PAYMENT_METHODS };

// ── Payout schedule ─────────────────────────────────────────────────────────
// Semi-monthly: paid on the 14th and 28th of every month (24 payouts/year —
// deliberately NOT the same as true bi-weekly's 26). "Bi-weekly" in the UI is
// just the label the team uses; this file and the schema call it semi-monthly.

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

function daysInMonth(year: number, month: number): number {
  return new Date(year, month, 0).getDate(); // month is 1-indexed here
}

export type WeekendRule = 'prior_business_day' | 'none';

export function getWeekendRule(): WeekendRule {
  const db = getDb();
  const row = db.prepare("SELECT value FROM settings WHERE key = 'payroll_weekend_rule'").get() as any;
  return (row?.value as WeekendRule) ?? 'prior_business_day';
}

export function setWeekendRule(rule: WeekendRule) {
  const db = getDb();
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('payroll_weekend_rule', ?)").run(rule);
}

function isWeekend(date: Date): boolean {
  const day = date.getDay();
  return day === 0 || day === 6;
}

// If the nominal payout date lands on a weekend, roll back to the prior
// business day (Friday). Configurable — 'none' pays exactly on the nominal date.
function adjustForWeekend(date: Date, rule: WeekendRule): Date {
  if (rule === 'none') return date;
  const d = new Date(date);
  while (isWeekend(d)) d.setDate(d.getDate() - 1);
  return d;
}

export function getPayoutDate(year: number, month: number, nominalDay: 14 | 28, rule: WeekendRule = getWeekendRule()): string {
  const raw = new Date(year, month - 1, nominalDay);
  const adjusted = adjustForWeekend(raw, rule);
  return `${adjusted.getFullYear()}-${pad(adjusted.getMonth() + 1)}-${pad(adjusted.getDate())}`;
}

export interface PeriodBounds {
  periodStart: string; // YYYY-MM-DD
  periodEnd: string;
  payoutDate: string; // weekend-adjusted actual date money moves
  nominalDay: 14 | 28;
}

// Which semi-monthly period a given calendar date falls in. Days 1–14 pay out
// on the 14th; days 15–end-of-month pay out on the 28th (periodEnd runs to
// the actual last day of the month — 28/29/30/31 — so no day is ever orphaned
// between periods; only payoutDate stays pinned to the nominal 14th/28th).
export function getPeriodForDate(date: Date, rule: WeekendRule = getWeekendRule()): PeriodBounds {
  const year = date.getFullYear();
  const month = date.getMonth() + 1;
  const day = date.getDate();

  if (day <= 14) {
    return {
      periodStart: `${year}-${pad(month)}-01`,
      periodEnd: `${year}-${pad(month)}-14`,
      payoutDate: getPayoutDate(year, month, 14, rule),
      nominalDay: 14,
    };
  }
  return {
    periodStart: `${year}-${pad(month)}-15`,
    periodEnd: `${year}-${pad(month)}-${pad(daysInMonth(year, month))}`,
    payoutDate: getPayoutDate(year, month, 28, rule),
    nominalDay: 28,
  };
}

// Every period from a start date through today (inclusive) — used to backfill
// any periods an employee should have but doesn't have a row for yet.
export function listPeriodsThrough(startDate: Date, throughDate: Date, rule: WeekendRule = getWeekendRule()): PeriodBounds[] {
  const periods: PeriodBounds[] = [];
  let cursor = new Date(startDate.getFullYear(), startDate.getMonth(), startDate.getDate());
  const seen = new Set<string>();
  while (cursor <= throughDate) {
    const p = getPeriodForDate(cursor, rule);
    if (!seen.has(p.payoutDate)) {
      seen.add(p.payoutDate);
      periods.push(p);
    }
    // jump to the first day of the next half
    cursor = new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate() + 1);
  }
  return periods;
}

export function getActiveEmployees(): Employee[] {
  const db = getDb();
  return db.prepare('SELECT * FROM employees WHERE active = 1 ORDER BY name').all() as Employee[];
}

export function getEmployeeById(id: number): Employee | undefined {
  const db = getDb();
  return db.prepare('SELECT * FROM employees WHERE id = ?').get(id) as Employee | undefined;
}

export function getEmployeeByEmail(email: string): Employee | undefined {
  const db = getDb();
  return db.prepare('SELECT * FROM employees WHERE LOWER(email) = ?').get(email.trim().toLowerCase()) as Employee | undefined;
}

// Ensures a pay_periods row exists for this employee/payout date, snapshotting
// their CURRENT base rate at creation time — later base-rate changes never
// retroactively alter a period that's already been created.
export function ensurePeriod(employeeId: number, bounds: PeriodBounds): number {
  const db = getDb();
  const existing = db.prepare('SELECT id FROM pay_periods WHERE employee_id = ? AND payout_date = ?').get(employeeId, bounds.payoutDate) as any;
  if (existing) return existing.id;

  const employee = getEmployeeById(employeeId);
  const baseAmount = employee?.base_amount_per_period ?? 0;
  const result = db.prepare(
    `INSERT INTO pay_periods (employee_id, period_start, period_end, payout_date, base_amount, status)
     VALUES (?, ?, ?, ?, ?, 'pending')`
  ).run(employeeId, bounds.periodStart, bounds.periodEnd, bounds.payoutDate, baseAmount);
  return result.lastInsertRowid as number;
}

// A removed line (voided_at set) is left out of bonusItems and of the total, so every
// reader — the employee's own view, the Income Statement — sees only what is really owed.
// includeVoided adds them back as voidedItems, for the admin screens that can restore them.
export function getPeriodWithTotal(periodId: number, opts: { includeVoided?: boolean } = {}): PayPeriodWithTotal | undefined {
  const db = getDb();
  const period = db.prepare('SELECT * FROM pay_periods WHERE id = ?').get(periodId) as any;
  if (!period) return undefined;
  const bonusItems = db.prepare('SELECT * FROM pay_period_bonuses WHERE pay_period_id = ? AND voided_at IS NULL ORDER BY added_at, id').all(periodId) as any[];
  const paymentRecords = db.prepare('SELECT * FROM payment_records WHERE pay_period_id = ? ORDER BY paid_at DESC, id DESC').all(periodId) as any[];
  const totalAmount = period.base_amount + bonusItems.reduce((s, b) => s + b.amount, 0);
  const voidedItems = opts.includeVoided
    ? db.prepare('SELECT * FROM pay_period_bonuses WHERE pay_period_id = ? AND voided_at IS NOT NULL ORDER BY voided_at, id').all(periodId) as PayPeriodBonus[]
    : undefined;
  return { ...period, bonusItems, ...(voidedItems ? { voidedItems } : {}), paymentRecords, totalAmount };
}

export interface RecordPaymentInput {
  amount: number;
  method: PaymentMethod;
  reference?: string | null;
  notes?: string | null;
  paidAt?: string; // YYYY-MM-DD, defaults to today
  recordedBy?: string | null;
}

// Logs a payment record (kept permanently, even across an undo) and marks the
// period paid. A period can end up with more than one record if it was
// undone and paid again — that's a feature, not a bug, for "what actually
// happened" history.
export function recordPayment(periodId: number, input: RecordPaymentInput) {
  const db = getDb();
  db.prepare(`
    INSERT INTO payment_records (pay_period_id, amount, method, reference, notes, paid_at, recorded_by)
    VALUES (?, ?, ?, ?, ?, COALESCE(?, date('now')), ?)
  `).run(periodId, input.amount, input.method, input.reference || null, input.notes || null, input.paidAt || null, input.recordedBy || null);

  db.prepare("UPDATE pay_periods SET status = 'paid', paid_at = datetime('now') WHERE id = ?").run(periodId);
}

// Reverts a period to pending. Does NOT delete payment_records — the ledger
// stays intact so a mistaken mark-paid still leaves a trace of what happened.
export function undoPayment(periodId: number) {
  const db = getDb();
  db.prepare("UPDATE pay_periods SET status = 'pending', paid_at = NULL WHERE id = ?").run(periodId);
}

export function getPeriodsForEmployee(employeeId: number, opts: { includeVoided?: boolean } = {}): PayPeriodWithTotal[] {
  const db = getDb();
  const periods = db.prepare('SELECT id FROM pay_periods WHERE employee_id = ? ORDER BY payout_date DESC').all(employeeId) as any[];
  return periods.map(p => getPeriodWithTotal(p.id, opts)!).filter(Boolean);
}

// ── Editing a payout ────────────────────────────────────────────────────────
// Everything below is for a payout that has NOT been paid yet. Once it is marked paid
// its total has to keep matching what was actually sent, so it stays as it is — "Undo —
// Mark as Pending" first if it genuinely needs correcting.
export class PayrollEditError extends Error {
  constructor(message: string, public status: number = 400) {
    super(message);
    this.name = 'PayrollEditError';
  }
}

function requirePendingPeriod(periodId: number): void {
  const period = getDb().prepare('SELECT status FROM pay_periods WHERE id = ?').get(periodId) as { status: string } | undefined;
  if (!period) throw new PayrollEditError('Pay period not found', 404);
  if (period.status === 'paid') throw new PayrollEditError('This payout is already marked paid — use "Undo — Mark as Pending" before changing it.', 409);
}

function requireLine(periodId: number, bonusId: number, wantVoided: boolean): PayPeriodBonus {
  const line = getDb().prepare('SELECT * FROM pay_period_bonuses WHERE id = ? AND pay_period_id = ?').get(bonusId, periodId) as PayPeriodBonus | undefined;
  if (!line || !!line.voided_at !== wantVoided) throw new PayrollEditError(wantVoided ? 'That line is not removed' : 'Line not found', 404);
  return line;
}

const money = (v: unknown): number => {
  const n = typeof v === 'string' && v.trim() === '' ? NaN : Number(v);
  if (!Number.isFinite(n)) throw new PayrollEditError('amount must be a number');
  return Math.round(n * 100) / 100;
};

// This payout's own base, for when it needs to differ from the employee's usual rate
// (the base is copied onto each payout when it is created, so editing the employee's
// rate never reaches a payout that already exists).
export function setPeriodBase(periodId: number, amount: unknown): void {
  requirePendingPeriod(periodId);
  const base = money(amount);
  if (base < 0) throw new PayrollEditError('base cannot be negative');
  getDb().prepare('UPDATE pay_periods SET base_amount = ? WHERE id = ?').run(base, periodId);
}

export function addBonusLine(periodId: number, description: unknown, amount: unknown, by: string): void {
  requirePendingPeriod(periodId);
  const text = String(description ?? '').trim();
  if (!text) throw new PayrollEditError('description is required');
  getDb().prepare('INSERT INTO pay_period_bonuses (pay_period_id, description, amount, added_by) VALUES (?, ?, ?, ?)')
    .run(periodId, text, money(amount), by);
}

// Amount for any line; the wording only for a line somebody typed — an automatic line
// is found again by its wording, so renaming one would just get a fresh copy created.
export function updateBonusLine(periodId: number, bonusId: number, patch: { amount?: unknown; description?: unknown }, by: string): void {
  requirePendingPeriod(periodId);
  const line = requireLine(periodId, bonusId, false);
  const sets: string[] = [];
  const values: unknown[] = [];
  if (patch.amount !== undefined) { sets.push('amount = ?'); values.push(money(patch.amount)); }
  if (patch.description !== undefined) {
    const text = String(patch.description).trim();
    if (!text) throw new PayrollEditError('description cannot be empty');
    if (line.added_by === 'system' && text !== line.description) {
      throw new PayrollEditError("An automatic line's wording can't be changed — change its amount, or remove it and add your own.");
    }
    sets.push('description = ?'); values.push(text);
  }
  if (sets.length === 0) throw new PayrollEditError('Nothing to change');
  getDb().prepare(`UPDATE pay_period_bonuses SET ${sets.join(', ')}, edited_by = ?, edited_at = datetime('now') WHERE id = ?`).run(...values, by, bonusId);
}

// Removing is marking, not deleting: the sync recreates any automatic line it cannot
// find, so a deleted one came straight back. The row stays (and is skipped), counts for
// nothing, and can be restored.
export function removeBonusLine(periodId: number, bonusId: number, by: string): void {
  requirePendingPeriod(periodId);
  requireLine(periodId, bonusId, false);
  getDb().prepare("UPDATE pay_period_bonuses SET voided_at = datetime('now'), voided_by = ? WHERE id = ?").run(by, bonusId);
}

// Restoring counts as an edit by a person, which is what tells the sync not to take an
// automatic line off again just because the client churned — "pay it anyway" sticks.
export function restoreBonusLine(periodId: number, bonusId: number, by: string): void {
  requirePendingPeriod(periodId);
  requireLine(periodId, bonusId, true);
  getDb().prepare("UPDATE pay_period_bonuses SET voided_at = NULL, voided_by = NULL, edited_by = ?, edited_at = datetime('now') WHERE id = ?").run(by, bonusId);
}

// Makes sure the employee has a row for the current period (today) — called
// lazily on read rather than via a background job, matching this app's
// no-cron convention (see initSchema's own seeding pattern).
export function ensureCurrentPeriod(employeeId: number): number {
  const bounds = getPeriodForDate(new Date());
  return ensurePeriod(employeeId, bounds);
}

export interface HumanLaborItem { employeeId: number; name: string; role: string; amount: number }

// Real payroll cost for a calendar month — sums BOTH semi-monthly periods
// (the 14th and 28th payouts that fall in this month) for every active
// employee, using their actual recorded totals (base + any bonuses logged
// that period), not an estimate. This is the source of truth Income
// Statement's Human Labor line syncs to, replacing the old manually-entered
// expense_items('payroll') roster.
export function getHumanLaborForMonth(month: string): { total: number; items: HumanLaborItem[] } {
  const [y, m] = month.split('-').map(Number);
  const period1Bounds = getPeriodForDate(new Date(y, m - 1, 10)); // day 10 -> first half (14th payout)
  const period2Bounds = getPeriodForDate(new Date(y, m - 1, 20)); // day 20 -> second half (28th payout)

  const items: HumanLaborItem[] = getActiveEmployees().map(emp => {
    const p1 = getPeriodWithTotal(ensurePeriod(emp.id, period1Bounds))!;
    const p2 = getPeriodWithTotal(ensurePeriod(emp.id, period2Bounds))!;
    return { employeeId: emp.id, name: emp.name, role: emp.role, amount: p1.totalAmount + p2.totalAmount };
  });

  return { total: items.reduce((s, i) => s + i.amount, 0), items };
}
