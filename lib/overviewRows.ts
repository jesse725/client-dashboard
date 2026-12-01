import { getDb } from './db';
import { liveForClients, type OverviewClient } from './overviewLive';
import type { Side } from './side';

// The Client Success rows: every client's saved record, its quote totals and latest check-in
// sentiment, and the live GoHighLevel / Meta figures. Used by the Client Success page (through
// /api/admin/overview) and by the agent API.
//
// The rows INCLUDE the saved API keys and the share-link token — every caller must strip what its
// reader may not see.
export async function loadOverviewRows(opts: { side?: Side | null; refresh?: boolean } = {}): Promise<Record<string, any>[]> {
  const db = getDb();
  const { side } = opts;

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
  `).all(...(side ? [side] : [])) as Record<string, any>[];

  // The live GHL leads/in-home counts and ad spend (Meta > manual > estimate) — the
  // same priority logic the individual client dashboard uses — come from
  // lib/overviewLive.ts: kept from the last time they were computed and served at
  // once, with anything out of date brought up to date behind the response.
  const agencyGhlKey = (db.prepare(`SELECT value FROM settings WHERE key = 'ghl_agency_key'`).get() as { value: string } | undefined)?.value ?? '';
  const live = await liveForClients(clients as unknown as OverviewClient[], agencyGhlKey, { refresh: opts.refresh });
  return clients.map((c) => {
    const l = live.get(c.id)!;
    // live_age_ms is measured here, on the server, so the page never has to compare its own
    // clock with ours to say how old the numbers are.
    return { ...c, ...l.parts, live_as_of: l.asOf, live_age_ms: Math.max(0, Date.now() - l.asOf), live_refreshing: l.refreshing };
  });
}
