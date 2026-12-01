import type Database from 'better-sqlite3';

// Client Success's stages (the Journey board's columns), plus the value a new row starts with.
export const CLIENT_STATUSES = [
  'Active', 'Onboarding', 'Launching', '14 Day Check-in', '28 Day Check-in', 'Month 1', 'Month 2', 'Month 3+', 'At Risk', 'Churned',
] as const;

// What follows from writing client_status. "Month N" records N months paid — kept through a later
// At Risk / Churned, so lifetime value survives churn. churned_at is set the moment the status becomes
// exactly 'Churned' and cleared when it becomes anything else. Payroll and Income read both.
export function applyStatusEffects(db: Database.Database, clientId: number | string, status: string): void {
  const month = status.match(/^Month (\d+)/);
  if (month) db.prepare('UPDATE clients SET months_paid = ? WHERE id = ?').run(Number(month[1]), clientId);
  db.prepare('UPDATE clients SET churned_at = ? WHERE id = ?')
    .run(status === 'Churned' ? new Date().toISOString().slice(0, 10) : null, clientId);
}
