import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions, requireFinancialAccess } from '@/lib/auth';
import { revokeAgentKey } from '@/lib/agent/keys';

// Revoke a key: it stops working at once, and its history stays. The owner only.
export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireFinancialAccess();
  if (!auth.ok) return auth.response;
  const { id } = await params;
  if (!/^\d+$/.test(id)) return NextResponse.json({ error: 'Invalid key id.' }, { status: 400 });
  const by = ((await getServerSession(authOptions))?.user as { email?: string } | undefined)?.email ?? 'the owner';
  if (!revokeAgentKey(Number(id), by)) return NextResponse.json({ error: 'No active key with that id.' }, { status: 404 });
  console.info(`[agent] key #${id} revoked by ${by}`);
  return NextResponse.json({ ok: true });
}
