import { NextRequest, NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions, requireFinancialAccess } from '@/lib/auth';
import { getDb } from '@/lib/db';

// Switch an admin's BILLING ACCESS on or off: the retainer, and the MRR / lifetime value worked out
// from it, become visible and editable for them (lib/auth.ts, canManageBilling). Nothing else opens —
// not the Income Statement, Sales Tracker or Payroll, which stay with the owner.
//
// The owner only. An admin who has billing access cannot hand it on, and cannot give it to themselves.
// Only an admin login can hold it: a client's own login is never given anyone's retainer.
//
//   PATCH { billing_access: true | false }
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireFinancialAccess();
  if (!auth.ok) return auth.response;

  const { id } = await params;
  const userId = /^\d+$/.test(id) ? Number(id) : NaN;
  if (!Number.isInteger(userId) || userId < 1) return NextResponse.json({ error: 'Invalid user id.' }, { status: 400 });

  const body = await req.json().catch(() => null);
  if (typeof body?.billing_access !== 'boolean') {
    return NextResponse.json({ error: 'Send { billing_access: true } or { billing_access: false }.' }, { status: 400 });
  }

  const db = getDb();
  const target = db.prepare('SELECT id, email, name, role FROM users WHERE id = ?').get(userId) as
    { id: number; email: string; name: string; role: string } | undefined;
  if (!target) return NextResponse.json({ error: 'User not found.' }, { status: 404 });
  if (target.role !== 'admin') {
    return NextResponse.json({ error: 'Only an admin login can have billing access.' }, { status: 400 });
  }

  db.prepare('UPDATE users SET billing_access = ? WHERE id = ?').run(body.billing_access ? 1 : 0, userId);
  const by = ((await getServerSession(authOptions))?.user as { email?: string } | undefined)?.email ?? 'the owner';
  console.info(`[access] billing access for ${target.email} (user #${target.id}) switched ${body.billing_access ? 'ON' : 'OFF'} by ${by}`);

  return NextResponse.json({ id: target.id, email: target.email, name: target.name, billing_access: body.billing_access ? 1 : 0 });
}
