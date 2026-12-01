import { NextRequest, NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions, requireFinancialAccess } from '@/lib/auth';
import { recentChanges } from '@/lib/agent/audit';
import { createAgentKey, listAgentKeys } from '@/lib/agent/keys';

// The owner's page for AI-agent keys (Admin Settings > Agent access). The owner only: a key edits
// client data like an admin does, so nobody else may make one — not an admin with billing access, and
// never an agent itself.
const noStore = { headers: { 'Cache-Control': 'no-store' } };

export async function GET() {
  const auth = await requireFinancialAccess();
  if (!auth.ok) return auth.response;
  return NextResponse.json({ keys: listAgentKeys(), changes: recentChanges(50) }, noStore);
}

// { name, billing_access } → the new key, shown this once.
export async function POST(req: NextRequest) {
  const auth = await requireFinancialAccess();
  if (!auth.ok) return auth.response;
  const body = await req.json().catch(() => null);
  const name = typeof body?.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > 60) return NextResponse.json({ error: 'Give the key a name (up to 60 characters).' }, { status: 400 });
  if (body.billing_access !== undefined && typeof body.billing_access !== 'boolean') {
    return NextResponse.json({ error: 'billing_access must be true or false.' }, { status: 400 });
  }
  const by = ((await getServerSession(authOptions))?.user as { email?: string } | undefined)?.email ?? 'the owner';
  const created = createAgentKey({ name, billing: body.billing_access === true, by });
  console.info(`[agent] key "${name}" (#${created.info.id}) created by ${by}${created.info.billing ? ' WITH billing access' : ''}`);
  return NextResponse.json(created, { status: 201, ...noStore });
}
