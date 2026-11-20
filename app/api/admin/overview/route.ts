import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions, canManageBilling } from '@/lib/auth';
import { getDb } from '@/lib/db';
import { liveForClients, type OverviewClient } from '@/lib/overviewLive';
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

  const db = getDb();
  // ?side=av|alf: only that side's clients. The two sides of Client Success are separate views
  // of the same clients table, and filtering here (not in the page) also means a side never
  // spends GoHighLevel or Meta calls on the other side's clients.
  const side = parseSide(new URL(req.url).searchParams.get('side'));

  const clients = db.prepare(`
    SELECT
      c.*,
      COUNT(q.id)                                                                AS total_quotes,
      COALESCE(SUM(q.value), 0)                                                  AS total_quoted_value,
      COUNT(CASE WHEN q.status = 'closed' THEN 1 END)                            AS closed_deals,
      COALESCE(SUM(CASE WHEN q.status = 'closed' THEN q.value ELSE 0 END), 0)   AS revenue_closed,
      CAST((julianday('now') - julianday(c.start_date)) AS INTEGER)              AS days_as_client,
      -- LTV = confirmed months paid (the Kanban "Month N" stage an admin
      -- moved this client's card to, not elapsed calendar time) × retainer.
      -- See lib/db.ts's months_paid migration for how this stays accurate
      -- through a client later moving to At Risk/Churned.
      c.months_paid * COALESCE(c.retainer_price, 0)                              AS total_payments_received,
      (SELECT cn.client_sentiment FROM call_notes cn
       WHERE cn.client_id = c.id AND cn.call_type = 'checkin' AND cn.client_sentiment IS NOT NULL
       ORDER BY cn.id DESC LIMIT 1)                                              AS latest_sentiment
    FROM clients c
    LEFT JOIN quotes q ON q.client_id = c.id
    WHERE c.onboard_status != 'pending'${side ? ' AND c.vertical = ?' : ''}
    GROUP BY c.id
    ORDER BY c.start_date DESC
  `).all(...(side ? [side] : [])) as any[];

  // The live GHL leads/in-home counts and ad spend (Meta > manual > estimate) — the
  // same priority logic the individual client dashboard uses — come from
  // lib/overviewLive.ts: kept from the last time they were computed and served at
  // once, with anything out of date brought up to date behind the response.
  const agencyGhlKey = (db.prepare(`SELECT value FROM settings WHERE key = 'ghl_agency_key'`).get() as any)?.value ?? '';
  // ?refresh=1 (the Sync button) computes everything now and skips the 10-minute Meta
  // cache; a failed refresh still falls back to the last good figure, marked stale.
  const refresh = new URL(req.url).searchParams.get('refresh') === '1';
  const live = await liveForClients(clients as OverviewClient[], agencyGhlKey, { refresh });
  const enriched = clients.map((c) => {
    const l = live.get(c.id)!;
    // live_age_ms is measured here, on the server, so the page never has to compare its own
    // clock with ours to say how old the numbers are.
    return { ...c, ...l.parts, live_as_of: l.asOf, live_age_ms: Math.max(0, Date.now() - l.asOf), live_refreshing: l.refreshing };
  });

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
  // This is the Kanban drag-and-drop's only write path for client_status —
  // months_paid/churned_at maintenance is piggybacked here rather than a
  // second route, since both are purely derived from this same field.
  const hasStatus = typeof client_status === 'string' && client_status.length > 0;
  const monthMatch = hasStatus ? client_status.match(/^Month (\d+)/) : null;
  // null = leave months_paid unchanged (COALESCE below) — only an explicit
  // "Month N" move ever sets it, so it survives a later move to At Risk/
  // Churned instead of resetting.
  const monthsPaidValue = monthMatch ? Number(monthMatch[1]) : null;

  db.prepare(`
    UPDATE clients SET
      client_status         = COALESCE(?, client_status),
      internal_notes        = COALESCE(?, internal_notes),
      checkin_count         = COALESCE(?, checkin_count),
      testimonial_collected = COALESCE(?, testimonial_collected),
      months_paid           = COALESCE(?, months_paid)
    WHERE id = ?
  `).run(
    client_status ?? null,
    internal_notes ?? null,
    checkin_count ?? null,
    testimonial_collected ?? null,
    monthsPaidValue,
    id
  );

  // churned_at tracks client_status directly — set the instant it becomes
  // exactly 'Churned', cleared the instant it becomes anything else. Kept as
  // its own statement since, unlike the fields above, NULL is itself a
  // meaningful value here rather than "leave unchanged".
  if (hasStatus) {
    db.prepare('UPDATE clients SET churned_at = ? WHERE id = ?').run(
      client_status === 'Churned' ? new Date().toISOString().slice(0, 10) : null,
      id
    );
  }

  return NextResponse.json({ ok: true });
}
