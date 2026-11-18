'use client';
// Landing screen: one row per client — how many leads, where they sit, the
// funnel rates, when it last synced, and what's wrong. Clicking a row opens that
// client's lead pool. A table on wide screens, cards on phones.

import { useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, Loader2, RefreshCw, Settings2 } from 'lucide-react';
import { STAGE_COLORS, STAGE_KEYS, StageKey } from '@/lib/leadTracker/stages';
import type { OverviewClient, OverviewResponse, RateDto } from '@/lib/leadTracker/types';
import { FlagBadge, fmtAgo, fmtRate, useStageLabels, useStageShort } from './ui';

type SortKey = 'name' | 'leads' | 'flags' | 'contact' | 'booking' | 'show' | 'sync';

const SORT_LABEL: Record<SortKey, string> = {
  flags: 'Most flags', name: 'Name', leads: 'Most leads', contact: 'Contact rate', booking: 'Booking rate', show: 'Show rate', sync: 'Oldest sync',
};

const TH = 'text-left px-2.5 py-3 text-xs font-semibold uppercase tracking-wide whitespace-nowrap';

export default function ClientOverview({
  data, isAdmin, syncingId, onOpenClient, onSync, onMap,
}: {
  data: OverviewResponse;
  isAdmin: boolean;
  syncingId: number | null;
  onOpenClient: (clientId: number) => void;
  onSync: (clientId: number) => void;
  onMap: (clientId: number) => void;
}) {
  const STAGE_LABELS = useStageLabels();
  const STAGE_SHORT = useStageShort();
  // Default: the clients with the most problems first.
  const [sort, setSort] = useState<{ key: SortKey; dir: 'asc' | 'desc' }>({ key: 'flags', dir: 'desc' });
  const asOfMs = Date.parse(data.asOf);
  const anyUnmappedLeads = data.clients.some((c) => c.byStage.unmapped > 0);
  const t = data.thresholds;

  const rows = useMemo(() => {
    const val = (c: OverviewClient): number | string => {
      switch (sort.key) {
        case 'name': return c.name.toLowerCase();
        case 'leads': return c.leads;
        case 'flags': return c.flags.length;
        // n/a sorts below every real number
        case 'contact': return c.rates.contact.pct ?? -1;
        case 'booking': return c.rates.booking.pct ?? -1;
        case 'show': return c.rates.show.pct ?? -1;
        case 'sync': return c.minutesSinceSuccess ?? Number.POSITIVE_INFINITY;
      }
    };
    const dir = sort.dir === 'asc' ? 1 : -1;
    return [...data.clients].sort((a, b) => {
      // Churned clients always stay at the bottom, whatever the sort.
      if (a.churned !== b.churned) return Number(a.churned) - Number(b.churned);
      const x = val(a), y = val(b);
      const cmp = x < y ? -1 : x > y ? 1 : a.name.localeCompare(b.name);
      return cmp * dir;
    });
  }, [data.clients, sort]);

  // ── Shared presentation ──
  function rateView(c: OverviewClient, r: RateDto, targetPct: number) {
    // Same conditions the flag uses, so a red rate always has a flag behind it
    // (rates aren't judged while a stage is unmapped, or on a tiny sample).
    const below = c.mappingComplete && r.pct !== null && r.den >= t.minSample && c.leads >= 10 && r.num * 100 < targetPct * r.den;
    return {
      text: fmtRate(r),
      color: r.pct === null ? 'var(--text-muted)' : below ? 'var(--red)' : 'var(--text)',
      italic: c.provisional && r.pct !== null,
      tip: r.pct === null
        ? 'n/a — nothing to measure yet'
        : `${r.num} of ${r.den}${c.provisional ? ' — provisional: the window includes leads from before tracking began' : ''}`,
    };
  }

  function syncView(c: OverviewClient) {
    if (c.syncStatus === 'running') {
      return (
        <span className="text-xs inline-flex items-center gap-1" style={{ color: 'var(--text-muted)' }}>
          <Loader2 size={12} className="animate-spin" /> Syncing…
        </span>
      );
    }
    const stale = c.minutesSinceSuccess === null || c.minutesSinceSuccess > 30;
    return (
      <span className="text-xs" title={c.syncError ?? c.syncWarning ?? undefined}
        style={{ color: c.syncStatus === 'error' || (stale && !c.churned) ? 'var(--red)' : 'var(--text-muted)' }}>
        {c.syncStatus === 'error' ? 'Failed · ' : ''}{c.lastSyncAt ? fmtAgo(c.lastSyncAt, asOfMs) : 'Never'}
      </span>
    );
  }

  function actions(c: OverviewClient) {
    return (
      <span className="inline-flex shrink-0" onClick={(e) => e.stopPropagation()}>
        {!c.churned && (
          <button
            className="btn-ghost p-1 inline-flex"
            title="Sync this client from GoHighLevel now"
            aria-label={`Sync ${c.name} now`}
            disabled={syncingId === c.clientId || c.syncStatus === 'running'}
            onClick={() => onSync(c.clientId)}
          >
            <RefreshCw size={12} className={syncingId === c.clientId ? 'animate-spin' : ''} />
          </button>
        )}
        {isAdmin && (
          <button className="btn-ghost p-1 inline-flex" title="Stage mapping" aria-label={`Stage mapping for ${c.name}`} onClick={() => onMap(c.clientId)}>
            <Settings2 size={12} />
          </button>
        )}
      </span>
    );
  }

  const flagList = (c: OverviewClient) =>
    c.flags.length === 0
      ? <span className="text-xs" style={{ color: 'var(--green)' }}>{c.churned ? '' : 'All clear'}</span>
      : c.flags.map((f) => <FlagBadge key={f.key + f.label} flag={f} />);

  function header(key: SortKey, label: string, align: 'left' | 'center' = 'left') {
    const on = sort.key === key;
    return (
      <th
        className={`${TH} cursor-pointer select-none ${align === 'center' ? 'text-center' : ''}`}
        style={{ color: on ? 'var(--text)' : 'var(--text-muted)' }}
        title={key === 'leads' ? `Leads created in the last ${data.windowDays} days` : undefined}
        onClick={() => setSort({ key, dir: on && sort.dir === 'desc' ? 'asc' : 'desc' })}
      >
        <span className="inline-flex items-center gap-1">
          {label}
          {on && (sort.dir === 'desc' ? <ArrowDown size={11} /> : <ArrowUp size={11} />)}
        </span>
      </th>
    );
  }

  const legendText = (
    <>
      Counts are leads created in the last {data.windowDays} days, by where they are now. Rates are
      contact = reached Contacted ÷ all leads, booking = reached Booked ÷ reached Contacted, show = showed ÷ booked
      (appointments already in the past only). <em>Italic</em> rates include leads from before tracking began.
      A red rate is below target ({t.targetContactPct}% / {t.targetBookingPct}% / {t.targetShowPct}%).
    </>
  );

  return (
    <>
      {/* ── Phones: one card per client ── */}
      <div className="md:hidden space-y-3">
        <label className="flex items-center gap-2 text-xs" style={{ color: 'var(--text-muted)' }}>
          Sort by
          <select className="input !w-auto text-xs" value={sort.key}
            onChange={(e) => setSort({ key: e.target.value as SortKey, dir: e.target.value === 'name' || e.target.value === 'sync' ? 'asc' : 'desc' })}>
            {(Object.keys(SORT_LABEL) as SortKey[]).map((k) => <option key={k} value={k}>{SORT_LABEL[k]}</option>)}
          </select>
        </label>

        {rows.map((c) => (
          <div key={c.clientId} className="card p-3 space-y-3 cursor-pointer" onClick={() => onOpenClient(c.clientId)}
            style={{ opacity: c.churned ? 0.5 : 1 }} role="button" tabIndex={0}
            onKeyDown={(e) => { if (e.key === 'Enter') onOpenClient(c.clientId); }}>
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <p className="font-semibold truncate">{c.name}</p>
                {c.churned && <p className="text-xs" style={{ color: 'var(--text-muted)' }}>Churned — not synced</p>}
              </div>
              {actions(c)}
            </div>

            <div className="flex flex-wrap gap-1">{flagList(c)}</div>

            <div className="grid grid-cols-4 gap-2 text-center">
              <div>
                <p className="font-semibold">{c.leads}</p>
                <p className="text-[10px] uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>Leads</p>
              </div>
              {([['Contact', c.rates.contact, t.targetContactPct], ['Booking', c.rates.booking, t.targetBookingPct], ['Show', c.rates.show, t.targetShowPct]] as const).map(([label, r, target]) => {
                const v = rateView(c, r, target);
                return (
                  <div key={label} title={v.tip}>
                    <p className="font-semibold" style={{ color: v.color, fontStyle: v.italic ? 'italic' : 'normal' }}>{v.text}</p>
                    <p className="text-[10px] uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>{label}</p>
                  </div>
                );
              })}
            </div>

            <div className="flex flex-wrap gap-1.5">
              {STAGE_KEYS.filter((k) => c.byStage[k] > 0).map((k) => (
                <span key={k} className="text-[11px] px-2 py-0.5 rounded-full font-medium"
                  style={{ background: `${STAGE_COLORS[k]}22`, color: STAGE_COLORS[k] }}>
                  {STAGE_LABELS[k]} {c.byStage[k]}
                </span>
              ))}
              {c.byStage.unmapped > 0 && (
                <span className="text-[11px] px-2 py-0.5 rounded-full font-medium" style={{ background: 'var(--surface-2)', color: 'var(--yellow)' }}>
                  Unmapped {c.byStage.unmapped}
                </span>
              )}
            </div>

            <p className="text-xs" style={{ color: 'var(--text-muted)' }}>Last sync: {syncView(c)}</p>
          </div>
        ))}
        {rows.length === 0 && <p className="card p-8 text-center text-sm" style={{ color: 'var(--text-muted)' }}>No clients to show yet.</p>}
        <p className="text-xs" style={{ color: 'var(--text-muted)' }}>{legendText}</p>
      </div>

      {/* ── Wider screens: the table ── */}
      <div className="card overflow-hidden hidden md:block">
        <div className="overflow-x-auto">
          <table className="w-full text-sm" style={{ minWidth: 1100 }}>
            <thead>
              <tr style={{ background: 'var(--surface-2)', borderBottom: '1px solid var(--border)' }}>
                {header('name', 'Client')}
                {header('flags', 'Flags')}
                {header('leads', 'Leads', 'center')}
                {STAGE_KEYS.map((k) => (
                  <th key={k} className="text-center px-1 py-3 text-[10px] font-semibold uppercase tracking-tight whitespace-nowrap"
                    style={{ color: STAGE_COLORS[k] }} title={`${STAGE_LABELS[k]} — leads in the window currently in this stage`}>
                    {STAGE_SHORT[k]}
                  </th>
                ))}
                {anyUnmappedLeads && (
                  <th className="text-center px-1 py-3 text-[10px] font-semibold uppercase tracking-tight whitespace-nowrap"
                    style={{ color: 'var(--yellow)' }} title="Leads in a stage that has not been mapped yet">Unmapped</th>
                )}
                {header('contact', 'Contact', 'center')}
                {header('booking', 'Booking', 'center')}
                {header('show', 'Show', 'center')}
                {header('sync', 'Last sync')}
              </tr>
            </thead>
            <tbody>
              {rows.map((c, i) => (
                <tr
                  key={c.clientId}
                  onClick={() => onOpenClient(c.clientId)}
                  className="hover:bg-[var(--surface-2)] cursor-pointer transition-colors"
                  style={{ borderBottom: i < rows.length - 1 ? '1px solid var(--border)' : 'none', opacity: c.churned ? 0.5 : 1 }}
                >
                  <td className="px-2.5 py-3">
                    <div className="flex items-center gap-1">
                      <span className="font-semibold whitespace-nowrap">{c.name}</span>
                      {actions(c)}
                    </div>
                    {c.churned && <p className="text-xs" style={{ color: 'var(--text-muted)' }}>Churned — not synced</p>}
                  </td>
                  <td className="px-2.5 py-3">
                    <div className="flex flex-wrap gap-1" style={{ minWidth: 180, maxWidth: 250 }}>{flagList(c)}</div>
                  </td>
                  <td className="px-2.5 py-3 text-center font-semibold">{c.leads}</td>
                  {STAGE_KEYS.map((k: StageKey) => (
                    <td key={k} className="px-1 py-3 text-center" style={{ color: c.byStage[k] > 0 ? 'var(--text)' : 'var(--text-muted)' }}>
                      {c.byStage[k] || '–'}
                    </td>
                  ))}
                  {anyUnmappedLeads && (
                    <td className="px-1 py-3 text-center" style={{ color: c.byStage.unmapped > 0 ? 'var(--yellow)' : 'var(--text-muted)' }}>
                      {c.byStage.unmapped || '–'}
                    </td>
                  )}
                  {([[c.rates.contact, t.targetContactPct], [c.rates.booking, t.targetBookingPct], [c.rates.show, t.targetShowPct]] as const).map(([r, target], j) => {
                    const v = rateView(c, r, target);
                    return (
                      <td key={j} className="px-2.5 py-3 text-center whitespace-nowrap font-semibold" title={v.tip}
                        style={{ color: v.color, fontStyle: v.italic ? 'italic' : 'normal' }}>
                        {v.text}
                      </td>
                    );
                  })}
                  <td className="px-2.5 py-3 whitespace-nowrap">{syncView(c)}</td>
                </tr>
              ))}
              {rows.length === 0 && (
                <tr>
                  <td colSpan={20} className="px-4 py-12 text-center text-sm" style={{ color: 'var(--text-muted)' }}>
                    No clients to show yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        <p className="px-4 py-3 text-xs border-t" style={{ borderColor: 'var(--border)', color: 'var(--text-muted)' }}>{legendText}</p>
      </div>
    </>
  );
}
