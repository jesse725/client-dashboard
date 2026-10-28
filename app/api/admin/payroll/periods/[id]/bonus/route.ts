import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions, requireFinancialAccess } from '@/lib/auth';
import {
  PayrollEditError, addBonusLine, getPeriodWithTotal, removeBonusLine, restoreBonusLine, updateBonusLine,
} from '@/lib/payroll';

// A payout's extra lines — bonuses, the automatic client-management fees, anything else.
// Every change is recorded against the signed-in admin (added_by / edited_by / voided_by)
// and only works while the payout is still pending; see the helpers in lib/payroll.ts.

async function actor(): Promise<string> {
  const session = await getServerSession(authOptions);
  return (session?.user as any)?.email ?? 'unknown';
}

const period = (id: string) => NextResponse.json({ period: getPeriodWithTotal(Number(id), { includeVoided: true }) });

function failure(e: unknown) {
  if (e instanceof PayrollEditError) return NextResponse.json({ error: e.message }, { status: e.status });
  throw e;
}

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireFinancialAccess();
  if (!auth.ok) return auth.response;

  const { id } = await params;
  const { description, amount } = await req.json();
  if (!description || amount == null) {
    return NextResponse.json({ error: 'description and amount are required' }, { status: 400 });
  }
  try {
    addBonusLine(Number(id), description, amount, await actor());
  } catch (e) {
    return failure(e);
  }
  return period(id);
}

// Change a line's amount (and, for a line somebody typed, its wording) in place — the
// "Variable Pay" quick-edit and the editable lines on the payout both use this — or, with
// { restore: true }, bring back a line that was removed.
export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireFinancialAccess();
  if (!auth.ok) return auth.response;

  const { searchParams } = new URL(req.url);
  const bonusId = searchParams.get('bonusId');
  if (!bonusId) return NextResponse.json({ error: 'bonusId query param required' }, { status: 400 });

  const { id } = await params;
  const body = await req.json();
  try {
    if (body.restore) restoreBonusLine(Number(id), Number(bonusId), await actor());
    else updateBonusLine(Number(id), Number(bonusId), { amount: body.amount, description: body.description }, await actor());
  } catch (e) {
    return failure(e);
  }
  return period(id);
}

// Removes a line from the payout. It is marked removed, not erased — an automatic line
// that was simply deleted would be recreated on the next page load — and can be restored.
export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireFinancialAccess();
  if (!auth.ok) return auth.response;

  const { searchParams } = new URL(req.url);
  const bonusId = searchParams.get('bonusId');
  if (!bonusId) return NextResponse.json({ error: 'bonusId query param required' }, { status: 400 });

  const { id } = await params;
  try {
    removeBonusLine(Number(id), Number(bonusId), await actor());
  } catch (e) {
    return failure(e);
  }
  return period(id);
}
