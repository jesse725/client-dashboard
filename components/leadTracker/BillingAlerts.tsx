'use client';
// Clients whose Meta ad account has a billing (or account) problem right now.
// One component, several homes: the team portal (media buyer / CSM), the Lead
// Tracker, Client Success, and — via useBillingAlertMap — the Activity Log.
//
// It only ever shows what GET /api/tracker/alerts returns, which is checked
// server-side for every request (admin or active team member; never a client).

import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, Loader2, RefreshCw } from 'lucide-react';
import type { AlertsResponse, BillingAlertDto } from '@/lib/leadTracker/types';
import type { Side } from '@/lib/side';
import { api, fmtAgo, fmtDate } from './ui';

const POLL_MS = 5 * 60_000;

// side: only that side's clients (AV or ALF); omitted = everyone.
function useAlerts(side?: Side) {
  const [data, setData] = useState<AlertsResponse | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    api<AlertsResponse>(`/api/tracker/alerts${side ? `?side=${side}` : ''}`)
      .then((d) => { if (!cancelled) setData(d); })
      // An alerts failure must never break the page it sits on.
      .catch(() => { /* nothing to show */ });
    return () => { cancelled = true; };
  }, [tick, side]);

  // The server re-checks Meta every 30 minutes; re-reading the stored answer
  // every few minutes is enough to see it change while a page stays open.
  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), POLL_MS);
    return () => clearInterval(t);
  }, []);

  return { data, setData, reload: useCallback(() => setTick((n) => n + 1), []) };
}

// client id → its problem, for pages that show a small badge per client.
export function useBillingAlertMap(): Map<number, BillingAlertDto> {
  const { data } = useAlerts();
  return useMemo(() => new Map((data?.alerts ?? []).map((a) => [a.clientId, a])), [data]);
}

export function BillingBadge({ alert }: { alert: BillingAlertDto | undefined }) {
  if (!alert) return null;
  const color = alert.kind === 'billing' ? 'var(--red)' : 'var(--yellow)';
  return (
    <span
      className="text-xs px-2 py-0.5 rounded-full font-medium whitespace-nowrap inline-flex items-center gap-1 cursor-help"
      style={{ background: `color-mix(in srgb, ${color} 16%, transparent)`, color }}
      title={`${alert.headline}. ${alert.detail}`}
    >
      <AlertTriangle size={10} /> {alert.kind === 'billing' ? 'Meta billing' : 'Meta account'}
    </span>
  );
}

export default function BillingAlerts({
  variant, footer, side,
}: {
  // Only this side's clients (AV or ALF); omitted = everyone.
  side?: Side;
  // banner: only shown when there is something wrong. panel: also says "all clear".
  variant: 'banner' | 'panel';
  footer?: React.ReactNode;
}) {
  const { data, setData } = useAlerts(side);
  const [checking, setChecking] = useState(false);

  async function recheck() {
    setChecking(true);
    try {
      setData(await api<AlertsResponse>('/api/tracker/alerts', { method: 'POST', body: JSON.stringify({ refresh: true, side }) }));
    } catch { /* the previous answer stays on screen */ } finally {
      setChecking(false);
    }
  }

  if (!data) return null;
  const asOfMs = Date.parse(data.asOf);

  if (data.alerts.length === 0) {
    if (variant === 'banner' || data.monitored === 0) return null;
    return (
      <p className="text-xs flex items-center gap-1.5" style={{ color: 'var(--text-muted)' }}>
        <CheckCircle2 size={12} style={{ color: 'var(--green)' }} />
        Meta billing: {data.monitored} ad account{data.monitored === 1 ? '' : 's'} checked, no problems
        {data.lastCheckedAt ? ` · ${fmtAgo(data.lastCheckedAt, asOfMs)}` : ''}
      </p>
    );
  }

  const billing = data.alerts.filter((a) => a.kind === 'billing');
  const hasError = data.alerts.some((a) => a.severity === 'error');
  const color = hasError ? 'var(--red)' : 'var(--yellow)';
  const other = data.alerts.length - billing.length;
  const title = billing.length > 0
    ? `Meta billing problem${billing.length === 1 ? '' : 's'} — ${billing.length} client${billing.length === 1 ? '' : 's'}`
      + (other > 0 ? ` (plus ${other} other ad-account problem${other === 1 ? '' : 's'})` : '')
    : `Meta ad account problem${data.alerts.length === 1 ? '' : 's'} — ${data.alerts.length} client${data.alerts.length === 1 ? '' : 's'}`;

  return (
    <div className="card p-4 mb-5" style={{ borderColor: color }} role="alert">
      <div className="flex items-start gap-3">
        <AlertTriangle size={16} className="shrink-0 mt-0.5" style={{ color }} />
        <div className="min-w-0 flex-1 space-y-3">
          <div className="flex items-center justify-between gap-3 flex-wrap">
            <p className="text-sm font-semibold" style={{ color }}>{title}</p>
            <button className="btn-ghost text-xs flex items-center gap-1.5" onClick={recheck} disabled={checking}
              title="Ask Meta again now — use this after the client has fixed their payment method">
              {checking ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />} Re-check now
            </button>
          </div>

          <ul className="space-y-3">
            {data.alerts.map((a) => (
              <li key={a.clientId} className="text-xs space-y-0.5">
                <p>
                  <strong className="text-sm" style={{ color: 'var(--text)' }}>{a.clientName}</strong>
                  <span className="ml-2 px-1.5 py-0.5 rounded-full font-medium"
                    style={{ background: `color-mix(in srgb, ${a.severity === 'error' ? 'var(--red)' : 'var(--yellow)'} 16%, transparent)`, color: a.severity === 'error' ? 'var(--red)' : 'var(--yellow)' }}>
                    {a.headline}
                  </span>
                </p>
                <p style={{ color: 'var(--text-muted)' }}>{a.detail}</p>
                <p style={{ color: 'var(--text-muted)' }}>
                  {a.since ? `Since ${fmtDate(a.since)} · ` : ''}checked {fmtAgo(a.checkedAt, asOfMs)}
                  {a.checkError && <span style={{ color: 'var(--yellow)' }}> · couldn&apos;t re-check just now ({a.checkError})</span>}
                </p>
              </li>
            ))}
          </ul>

          {footer}
        </div>
      </div>
    </div>
  );
}
