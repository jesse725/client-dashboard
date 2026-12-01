import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions, canManageBilling } from '@/lib/auth';
import { applyStatusEffects } from '@/lib/clientStatus';
import { getDb } from '@/lib/db';
import { loadOverviewRows } from '@/lib/overviewRows';
import { parseSide } from '@/lib/side';

export async function GET(req: Request) {
  const startedAt = Date.now();
  const session = await getServerSession(authOptions);
  const user = session?.user as any;
  if (!session || user?.role !== 'admin') {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  // Retainer, MRR and lifetime value go to the owner and to admins the owner gave billing access
  const showFinancials = canManageBilling(user.email);

  // ?side=av|alf: only that side's clients. The two sides of Client Success are separate views
  // of the same clients table, and filtering on the server (not in the page) also means a side
  // never spends GoHighLevel or Meta calls on the other side's clients.
  // ?refresh=1 (the Sync button) computes everything now and skips the 10-minute Meta cache; a
  // failed refresh still falls back to the last good figure, marked stale.
  const query = new URL(req.url).searchParams;
  const enriched = await loadOverviewRows({ side: parseSide(query.get('side')), refresh: query.get('refresh') === '1' });

  // Never send the raw Meta token / GHL key to the browser — this endpoint
  // previously returned the whole clients row (c.*), so every client's live
  // credentials were sitting in the network response for anyone with the tracker
  // open (including admins who aren't allowed to see financials). The page only
  // needs to know whether they exist, which has_meta_credentials covers.
  const withoutSecrets = enriched.map(({ meta_access_token: _m, ghl_api_key: _g, ...rest }: any) => ({
    ...rest, has_ghl_key: !!_g,
  }));

  const finalRows = showFinancials
    ? withoutSecrets
    : withoutSecrets.map(r => ({ ...r, retainer_price: null, total_payments_received: null }));

  return NextResponse.json(finalRows, { headers: { 'Server-Timing': `total;dur=${Date.now() - startedAt}` } });
}

export async function PATCH(req: Request) {
  const session = await getServerSession(authOptions);
  const user = session?.user as any;
  if (!session || user?.role !== 'admin') {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { id, client_status, internal_notes, checkin_count, testimonial_collected } = await req.json();
  if (!id) return NextResponse.json({ error: 'id required' }, { status: 400 });

  const db = getDb();
  db.prepare(`
    UPDATE clients SET
      client_status         = COALESCE(?, client_status),
      internal_notes        = COALESCE(?, internal_notes),
      checkin_count         = COALESCE(?, checkin_count),
      testimonial_collected = COALESCE(?, testimonial_collected)
    WHERE id = ?
  `).run(
    client_status ?? null,
    internal_notes ?? null,
    checkin_count ?? null,
    testimonial_collected ?? null,
    id
  );

  // This is the Kanban drag-and-drop's write path for client_status; months_paid and churned_at
  // follow from it (lib/clientStatus.ts).
  if (typeof client_status === 'string' && client_status.length > 0) applyStatusEffects(db, id, client_status);

  return NextResponse.json({ ok: true });
}
