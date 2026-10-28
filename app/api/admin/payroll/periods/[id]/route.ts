import { NextResponse } from 'next/server';
import { requireFinancialAccess } from '@/lib/auth';
import { PayrollEditError, getPeriodWithTotal, setPeriodBase } from '@/lib/payroll';

// This payout's own base amount. The base is copied onto each payout when it is
// created, so changing an employee's usual rate never reaches a payout that already
// exists — this is how one payout is corrected. Only while it is still pending.
export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireFinancialAccess();
  if (!auth.ok) return auth.response;

  const { id } = await params;
  const { baseAmount } = await req.json();
  try {
    setPeriodBase(Number(id), baseAmount);
  } catch (e) {
    if (e instanceof PayrollEditError) return NextResponse.json({ error: e.message }, { status: e.status });
    throw e;
  }
  return NextResponse.json({ period: getPeriodWithTotal(Number(id), { includeVoided: true }) });
}
