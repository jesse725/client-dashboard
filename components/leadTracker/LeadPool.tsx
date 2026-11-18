'use client';
// Every lead across the clients, server-paginated: filter by client / stage /
// source / created date / name, click the stage bar to filter, and switch to
// "Needs a call" for leads past their call-back standard.

import { useEffect, useState } from 'react';
import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight, Clock, Download, RefreshCw, Search, Settings2, X } from 'lucide-react';
import { CALL_PRIORITY, STAGE_KEYS, StageKey, UNMAPPED_LABEL, isStageKey } from '@/lib/leadTracker/stages';
import type { LeadDto, LeadsPage } from '@/lib/leadTracker/types';
import type { Side } from '@/lib/side';
import { ErrorNote, RawStageHint, Spinner, StageBadge, StageSummaryBar, api, fmtDate, fmtDateTime, fmtDuration, useStageLabels } from './ui';

export interface PoolFilters {
  clientId?: number;
  stage?: StageKey | 'unmapped';
  source?: string;
  from?: string;
  to?: string;
  q?: string;
}

type SortKey = 'name' | 'client' | 'stage' | 'time_in_stage' | 'source' | 'created' | 'appointment';
const NO_SOURCE = '__none__';

function filterParams(f: PoolFilters, tab: 'all' | 'needs_call', side?: Side): URLSearchParams {
  const p = new URLSearchParams();
  if (side) p.set('side', side);
  if (f.clientId !== undefined) p.set('client', String(f.clientId));
  if (f.stage) p.set('stage', f.stage);
  if (f.source) p.set('source', f.source);
  if (f.from) p.set('from', f.from);
  if (f.to) p.set('to', f.to);
  if (f.q) p.set('q', f.q);
  if (tab === 'needs_call') p.set('tab', 'needs_call');
  return p;
}

export default function LeadPool({
  isAdmin, filters, onFilters, onOpenLead, refreshKey, syncingId, onSync, onMap, side,
}: {
  // Only this side's clients (AV or ALF); omitted = everyone.
  side?: Side;
  isAdmin: boolean;
  filters: PoolFilters;
  onFilters: (f: PoolFilters) => void;
  onOpenLead: (id: number) => void;
  // Bumped by the parent after a sync so the list reloads.
  refreshKey: number;
  // Per-client actions, offered while a single client is selected.
  syncingId: number | null;
  onSync: (clientId: number) => void;
  onMap: (clientId: number) => void;
}) {
  const STAGE_LABELS = useStageLabels();
  const [tab, setTab] = useState<'all' | 'needs_call'>('all');
  const [sort, setSort] = useState<{ key: SortKey; dir: 'asc' | 'desc' }>({ key: 'created', dir: 'desc' });
  const [pageSize, setPageSize] = useState(50);
  const [search, setSearch] = useState(filters.q ?? '');

  // The page number belongs to the filters it was chosen under: change any of
  // them and it is simply back to 1 (no effect needed to "reset" it).
  const scopeKey = JSON.stringify([filters, tab, pageSize]);
  const [pageState, setPageState] = useState({ scope: scopeKey, page: 1 });
  const page = pageState.scope === scopeKey ? pageState.page : 1;
  const setPage = (p: number) => setPageState({ scope: scopeKey, page: p });

  // Debounce the name search so each keystroke isn't a request.
  useEffect(() => {
    const t = setTimeout(() => {
      if ((filters.q ?? '') !== search.trim()) onFilters({ ...filters, q: search.trim() || undefined });
    }, 300);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search]);

  // What the screen shows is always the answer to a specific request key; while
  // a newer request is in flight the previous answer stays up, dimmed.
  const requestKey = JSON.stringify([filters, tab, page, pageSize, sort, refreshKey, side]);
  const [loaded, setLoaded] = useState<{ key: string; list: LeadsPage; needs: number } | null>(null);
  const [failure, setFailure] = useState<{ key: string; message: string } | null>(null);

  useEffect(() => {
    let cancelled = false;
    const p = filterParams(filters, tab, side);
    p.set('page', String(page));
    p.set('pageSize', String(pageSize));
    p.set('sort', sort.key);
    p.set('dir', sort.dir);
    // The badge on "Needs a call" counts under every filter except stage.
    const countParams = filterParams({ ...filters, stage: undefined }, 'needs_call', side);
    countParams.set('pageSize', '1');
    Promise.all([
      api<LeadsPage>(`/api/tracker/leads?${p.toString()}`),
      api<LeadsPage>(`/api/tracker/leads?${countParams.toString()}`),
    ])
      .then(([list, count]) => {
        if (!cancelled) { setLoaded({ key: requestKey, list, needs: count.total }); setFailure(null); }
      })
      .catch((e) => {
        if (!cancelled) setFailure({ key: requestKey, message: e instanceof Error ? e.message : 'Could not load leads.' });
      });
    return () => { cancelled = true; };
    // requestKey encodes every input above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestKey]);

  const data = loaded?.list ?? null;
  const needsCount = loaded?.needs ?? null;
  const loading = loaded?.key !== requestKey && failure?.key !== requestKey;
  const error = failure?.message ?? null;

  const set = (patch: Partial<PoolFilters>) => onFilters({ ...filters, ...patch });
  const asOfMs = data ? Date.parse(data.asOf) : 0;
  const lastPage = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  const exportHref = `/api/tracker/export?${filterParams(filters, tab, side).toString()}`;
  const anyFilter = Object.values(filters).some((v) => v !== undefined && v !== '');

  const sortHeader = (key: SortKey, label: string) => {
    const on = sort.key === key && tab === 'all';
    return (
      <th
        className={`text-left px-4 py-3 text-xs font-semibold uppercase tracking-wide whitespace-nowrap ${tab === 'all' ? 'cursor-pointer select-none' : ''}`}
        style={{ color: on ? 'var(--text)' : 'var(--text-muted)' }}
        onClick={() => tab === 'all' && setSort({ key, dir: on && sort.dir === 'desc' ? 'asc' : 'desc' })}
      >
        <span className="inline-flex items-center gap-1">
          {label}
          {on && (sort.dir === 'desc' ? <ArrowDown size={11} /> : <ArrowUp size={11} />)}
        </span>
      </th>
    );
  };

  const timeCell = (l: LeadDto) => (
    <span className="whitespace-nowrap">
      {fmtDuration(asOfMs - Date.parse(l.stageChangedAt))}
      {l.overdue && (
        <span className="ml-2 text-xs inline-flex items-center gap-1" style={{ color: 'var(--red)' }}
          title={`Past its call-back standard by ${fmtDuration(l.overdueMinutes * 60_000)}`}>
          <Clock size={11} /> overdue {fmtDuration(l.overdueMinutes * 60_000)}
        </span>
      )}
    </span>
  );

  return (
    <div className="space-y-4">
      {/* Tabs */}
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div className="flex rounded-lg p-0.5 gap-0.5" style={{ background: 'var(--surface-2)', border: '1px solid var(--border)' }}>
          {([
            { key: 'all', label: 'All leads' },
            { key: 'needs_call', label: 'Needs a call' },
          ] as const).map((t) => (
            <button
              key={t.key}
              onClick={() => setTab(t.key)}
              className="px-3 py-1.5 rounded-md text-xs font-medium flex items-center gap-1.5 transition-all"
              style={{ background: tab === t.key ? 'var(--accent)' : 'transparent', color: tab === t.key ? '#fff' : 'var(--text-muted)' }}
            >
              {t.label}
              {t.key === 'needs_call' && needsCount !== null && (
                <span className="px-1.5 rounded-full text-[10px]"
                  style={{ background: tab === t.key ? 'rgba(255,255,255,0.25)' : needsCount > 0 ? 'var(--red)' : 'var(--border)', color: '#fff' }}>
                  {needsCount}
                </span>
              )}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          {filters.clientId !== undefined && (
            <>
              <button className="btn-ghost text-sm flex items-center gap-1.5" disabled={syncingId === filters.clientId}
                title="Pull this client's leads from GoHighLevel now" onClick={() => onSync(filters.clientId!)}>
                <RefreshCw size={13} className={syncingId === filters.clientId ? 'animate-spin' : ''} /> Sync now
              </button>
              {isAdmin && (
                <button className="btn-ghost text-sm flex items-center gap-1.5" onClick={() => onMap(filters.clientId!)}>
                  <Settings2 size={13} /> Stage mapping
                </button>
              )}
            </>
          )}
          {isAdmin && (
            <a href={exportHref} className="btn-ghost text-sm flex items-center gap-1.5" title="Download everything matching the current filters as a CSV">
              <Download size={13} /> Export CSV
            </a>
          )}
        </div>
      </div>

      {tab === 'needs_call' && (
        <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
          Leads past their call-back standard, most urgent first: {CALL_PRIORITY.map((s) => STAGE_LABELS[s]).join(' → ')}; oldest first within each.
        </p>
      )}

      {/* Filters */}
      <div className="card p-3 grid gap-2 grid-cols-2 md:grid-cols-3 lg:grid-cols-6">
        <select className="input" value={filters.clientId ?? ''} aria-label="Client"
          onChange={(e) => set({ clientId: e.target.value ? Number(e.target.value) : undefined })}>
          <option value="">All clients</option>
          {data?.clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
        <select className="input" value={filters.stage ?? ''} aria-label="Stage"
          onChange={(e) => {
            const v = e.target.value;
            set({ stage: v === 'unmapped' ? 'unmapped' : isStageKey(v) ? v : undefined });
          }}>
          <option value="">Any stage</option>
          {STAGE_KEYS.map((s) => <option key={s} value={s}>{STAGE_LABELS[s]}</option>)}
          <option value="unmapped">{UNMAPPED_LABEL}</option>
        </select>
        <select className="input" value={filters.source ?? ''} aria-label="Source"
          onChange={(e) => set({ source: e.target.value || undefined })}>
          <option value="">Any source</option>
          {data?.sources.map((s) => <option key={s} value={s}>{s}</option>)}
          {data?.hasNoSource && <option value={NO_SOURCE}>(no source)</option>}
        </select>
        <input type="date" className="input" value={filters.from ?? ''} aria-label="Created from"
          onChange={(e) => set({ from: e.target.value || undefined })} />
        <input type="date" className="input" value={filters.to ?? ''} aria-label="Created to"
          onChange={(e) => set({ to: e.target.value || undefined })} />
        <div className="relative">
          <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2" style={{ color: 'var(--text-muted)' }} />
          <input className="input pl-9" placeholder="Search name" value={search} onChange={(e) => setSearch(e.target.value)} />
        </div>
        {anyFilter && (
          <button className="btn-ghost text-xs flex items-center gap-1 justify-self-start col-span-2 md:col-span-3 lg:col-span-6"
            onClick={() => { setSearch(''); onFilters({}); }}>
            <X size={12} /> Clear filters
          </button>
        )}
      </div>

      {data && tab === 'all' && (
        <StageSummaryBar counts={data.stageSummary} active={filters.stage} onPick={(s) => set({ stage: s })} />
      )}

      {error && <ErrorNote message={error} />}
      {!data && !error && loading && <Spinner />}

      {data && (
        <>
          {/* Desktop table */}
          <div className="card overflow-hidden hidden md:block" style={{ opacity: loading ? 0.6 : 1, transition: 'opacity .15s' }}>
            <div className="overflow-x-auto">
              <table className="w-full text-sm" style={{ minWidth: 820 }}>
                <thead>
                  <tr style={{ background: 'var(--surface-2)', borderBottom: '1px solid var(--border)' }}>
                    {sortHeader('name', 'Contact')}
                    {sortHeader('client', 'Client')}
                    {sortHeader('stage', 'Stage')}
                    {sortHeader('time_in_stage', 'Time in stage')}
                    {sortHeader('source', 'Source')}
                    {sortHeader('created', 'Created')}
                    {sortHeader('appointment', 'Appointment')}
                  </tr>
                </thead>
                <tbody>
                  {data.rows.map((l, i) => (
                    <tr key={l.id} onClick={() => onOpenLead(l.id)}
                      className="hover:bg-[var(--surface-2)] cursor-pointer transition-colors"
                      style={{ borderBottom: i < data.rows.length - 1 ? '1px solid var(--border)' : 'none' }}>
                      <td className="px-4 py-3 font-semibold">{l.contactName}</td>
                      <td className="px-4 py-3 whitespace-nowrap">{l.clientName}</td>
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-2">
                          <StageBadge stage={l.stage} raw={l.ghlStageName} />
                          <RawStageHint stage={l.stage} raw={l.ghlStageName} />
                        </div>
                      </td>
                      <td className="px-4 py-3">{timeCell(l)}</td>
                      <td className="px-4 py-3" style={{ color: l.source ? 'var(--text)' : 'var(--text-muted)' }}>{l.source ?? '—'}</td>
                      <td className="px-4 py-3 whitespace-nowrap" title={fmtDateTime(l.createdAt)}>{fmtDate(l.createdAt)}</td>
                      <td className="px-4 py-3 whitespace-nowrap">{fmtDateTime(l.appointmentAt)}</td>
                    </tr>
                  ))}
                  {data.rows.length === 0 && (
                    <tr><td colSpan={7} className="px-4 py-12 text-center text-sm" style={{ color: 'var(--text-muted)' }}>
                      {tab === 'needs_call' ? 'Nobody is waiting on a call. 🎉' : 'No leads match these filters.'}
                    </td></tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* Mobile cards */}
          <div className="md:hidden space-y-2" style={{ opacity: loading ? 0.6 : 1 }}>
            {data.rows.map((l) => (
              <button key={l.id} onClick={() => onOpenLead(l.id)} className="card w-full text-left p-3 space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold">{l.contactName}</span>
                  <span className="flex items-center gap-2 min-w-0">
                    <RawStageHint stage={l.stage} raw={l.ghlStageName} />
                    <StageBadge stage={l.stage} raw={l.ghlStageName} />
                  </span>
                </div>
                <p className="text-xs" style={{ color: 'var(--text-muted)' }}>{l.clientName} · {l.source ?? 'No source'}</p>
                <p className="text-xs">In stage {timeCell(l)}</p>
                <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                  Created {fmtDate(l.createdAt)}{l.appointmentAt ? ` · Appt ${fmtDateTime(l.appointmentAt)}` : ''}
                </p>
              </button>
            ))}
            {data.rows.length === 0 && (
              <p className="card p-8 text-center text-sm" style={{ color: 'var(--text-muted)' }}>
                {tab === 'needs_call' ? 'Nobody is waiting on a call.' : 'No leads match these filters.'}
              </p>
            )}
          </div>

          {/* Pagination */}
          <div className="flex items-center justify-between flex-wrap gap-3 text-xs" style={{ color: 'var(--text-muted)' }}>
            <span>{data.total.toLocaleString()} lead{data.total === 1 ? '' : 's'}</span>
            <div className="flex items-center gap-2">
              <select className="input !w-auto text-xs" value={pageSize} aria-label="Rows per page"
                onChange={(e) => setPageSize(Number(e.target.value))}>
                {[25, 50, 100].map((n) => <option key={n} value={n}>{n} / page</option>)}
              </select>
              <button className="btn-ghost p-1.5" disabled={data.page <= 1} onClick={() => setPage(data.page - 1)} aria-label="Previous page"><ChevronLeft size={14} /></button>
              <span>Page {data.page} of {lastPage}</span>
              <button className="btn-ghost p-1.5" disabled={data.page >= lastPage} onClick={() => setPage(data.page + 1)} aria-label="Next page"><ChevronRight size={14} /></button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
