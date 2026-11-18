'use client';
// The Lead Tracker: a read-only mirror of every client's GoHighLevel pipeline,
// to spot problem accounts. Rendered as a tab inside Client Success for admins
// and on its own page for team members.
//
// Access is enforced by the API (every request is checked server-side); this
// component just doesn't render for a client session, and shows admin-only
// controls (settings, stage mapping, CSV) only when the server says the viewer
// is an admin.

import { useCallback, useEffect, useRef, useState } from 'react';
import { useSession } from 'next-auth/react';
import { ListChecks, RefreshCw, Settings } from 'lucide-react';
import type { OverviewResponse, SyncResultDto } from '@/lib/leadTracker/types';
import type { Side } from '@/lib/side';
import BillingAlerts from './BillingAlerts';
import ClientOverview from './ClientOverview';
import LeadDrawer from './LeadDrawer';
import LeadPool, { PoolFilters } from './LeadPool';
import SettingsPanel from './SettingsPanel';
import SetupAllPanel from './SetupAllPanel';
import StageMappingPanel from './StageMappingPanel';
import { ErrorNote, SideContext, Spinner, api, fmtAgo } from './ui';

const WINDOWS = [7, 30, 90] as const;
// If nothing has synced for this long, the background timer probably isn't
// running (or the server was asleep) — ask for a pass ourselves once.
const STALE_CATCHUP_MINUTES = 15;

// side: only that side's clients (AV or ALF — Client Success has one Lead Tracker per side); omitted = everyone,
// which is what the team's own page shows.
export default function LeadTrackerSection({ side }: { side?: Side } = {}) {
  const { data: session } = useSession();
  const role = (session?.user as { role?: string } | undefined)?.role;

  const [view, setView] = useState<'clients' | 'leads'>('clients');
  const [windowDays, setWindowDays] = useState<number>(30);
  const [overview, setOverview] = useState<OverviewResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filters, setFilters] = useState<PoolFilters>({});
  const [drawerLeadId, setDrawerLeadId] = useState<number | null>(null);
  const [mapping, setMapping] = useState<{ id: number; name: string } | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [syncingId, setSyncingId] = useState<number | null>(null);
  const [syncNote, setSyncNote] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [showSetup, setShowSetup] = useState(false);
  const [syncingAll, setSyncingAll] = useState(false);
  const caughtUp = useRef(false);
  const overviewRef = useRef<OverviewResponse | null>(null);

  const isAdmin = overview?.viewer.level === 'admin';

  // Reload by bumping a counter; the effect below does the fetching.
  const [reloadTick, setReloadTick] = useState(0);
  const reload = useCallback(() => setReloadTick((t) => t + 1), []);

  useEffect(() => {
    if (role === 'client') return;
    let cancelled = false;
    api<OverviewResponse>(`/api/tracker/overview?window=${windowDays}${side ? `&side=${side}` : ''}`)
      .then((o) => { if (!cancelled) { setOverview(o); setError(null); } })
      .catch((e) => { if (!cancelled) setError(e instanceof Error ? e.message : 'Could not load the Lead Tracker.'); });
    return () => { cancelled = true; };
  }, [windowDays, role, reloadTick, side]);

  useEffect(() => { overviewRef.current = overview; }, [overview]);

  // While "Sync all" is running, look again every few seconds until the pass is
  // over (or a couple of minutes have gone by).
  useEffect(() => {
    if (!syncingAll) return;
    const startedAt = Date.now();
    const t = setInterval(() => {
      reload();
      setRefreshKey((k) => k + 1);
      const o = overviewRef.current;
      if ((o && !o.syncRunning && Date.now() - startedAt > 6_000) || Date.now() - startedAt > 120_000) setSyncingAll(false);
    }, 4_000);
    return () => clearInterval(t);
  }, [syncingAll, reload]);

  // Catch-up: the background timer should keep data fresh. If it evidently
  // hasn't (nothing synced recently), start one pass and reload shortly after.
  useEffect(() => {
    if (!overview || caughtUp.current) return;
    const stale = overview.minutesSinceAnySync === null || overview.minutesSinceAnySync > STALE_CATCHUP_MINUTES;
    if (!stale || overview.syncRunning) return;
    caughtUp.current = true;
    api<{ started: boolean }>('/api/tracker/sync', { method: 'POST', body: JSON.stringify({ all: true }) })
      .then((r) => {
        if (r.started) setTimeout(() => { reload(); setRefreshKey((k) => k + 1); }, 20_000);
      })
      .catch(() => { /* the visible "Last sync" column already shows the staleness */ });
  }, [overview, reload]);

  async function syncAll() {
    setSyncNote(null);
    try {
      const r = await api<{ started: boolean }>('/api/tracker/sync', { method: 'POST', body: JSON.stringify({ all: true }) });
      setSyncNote(r.started ? 'Syncing every client — this takes a minute or two.' : 'A sync is already running — it will finish shortly.');
      setSyncingAll(true);
      reload();
    } catch (e) {
      setSyncNote(e instanceof Error ? e.message : 'Could not start the sync.');
    }
  }

  async function syncOne(clientId: number) {
    setSyncingId(clientId);
    setSyncNote(null);
    try {
      const r = await api<SyncResultDto>('/api/tracker/sync', { method: 'POST', body: JSON.stringify({ clientId }) });
      setSyncNote(
        r.status === 'ok'
          ? `${r.clientName}: synced — ${r.fetched} lead${r.fetched === 1 ? '' : 's'} read, ${r.created} new, ${r.stageChanges} stage change${r.stageChanges === 1 ? '' : 's'}.${r.warning ? ` Note: ${r.warning}` : ''}`
          : `${r.clientName}: sync failed — ${r.error ?? 'unknown error'}`,
      );
      reload();
      setRefreshKey((k) => k + 1);
    } catch (e) {
      setSyncNote(e instanceof Error ? e.message : 'Sync failed.');
    } finally {
      setSyncingId(null);
    }
  }

  if (role === 'client') return null;

  const asOfMs = overview ? Date.parse(overview.asOf) : 0;

  // How is everything, in one line.
  const live = overview?.clients.filter((c) => !c.churned) ?? [];
  const healthy = live.filter((c) => c.syncStatus !== 'error' && c.minutesSinceSuccess !== null && c.minutesSinceSuccess <= 30).length;
  const failing = live.filter((c) => c.syncStatus === 'error' || c.minutesSinceSuccess === null || c.minutesSinceSuccess > 30).length;
  const unmapped = live.filter((c) => !c.mappingComplete).length;
  const needsSetup = live.some((c) => !c.mappingComplete || c.totalStages === 0);

  return (
    <SideContext.Provider value={side}>
    <div className="space-y-5">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div className="flex items-center gap-3 flex-wrap">
          <div className="flex rounded-lg p-0.5 gap-0.5" style={{ background: 'var(--surface-2)', border: '1px solid var(--border)' }}>
            {([['clients', 'Clients'], ['leads', 'Leads']] as const).map(([key, label]) => (
              <button key={key} onClick={() => setView(key)}
                className="px-3 py-1.5 rounded-md text-xs font-medium transition-all"
                style={{ background: view === key ? 'var(--accent)' : 'transparent', color: view === key ? '#fff' : 'var(--text-muted)' }}>
                {label}
              </button>
            ))}
          </div>

          {view === 'clients' && (
            <div className="flex items-center gap-1.5 text-xs" style={{ color: 'var(--text-muted)' }}>
              Last
              {WINDOWS.map((d) => (
                <button key={d} onClick={() => setWindowDays(d)}
                  className="px-2 py-1 rounded-md font-medium"
                  style={{
                    background: windowDays === d ? 'var(--surface-2)' : 'transparent',
                    border: `1px solid ${windowDays === d ? 'var(--accent)' : 'var(--border)'}`,
                    color: windowDays === d ? 'var(--text)' : 'var(--text-muted)',
                  }}>
                  {d}d
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="flex items-center gap-3">
          {overview && (
            <span className="text-xs flex items-center gap-1.5" style={{ color: 'var(--text-muted)' }}>
              {overview.syncRunning && <RefreshCw size={11} className="animate-spin" />}
              {overview.minutesSinceAnySync === null
                ? 'Nothing synced yet'
                : `Updated ${fmtAgo(new Date(asOfMs - overview.minutesSinceAnySync * 60_000).toISOString(), asOfMs)}`}
            </span>
          )}
          <button className="btn-ghost text-sm flex items-center gap-1.5" onClick={syncAll} disabled={syncingAll}
            title="Pull every client's leads from GoHighLevel now">
            <RefreshCw size={13} className={syncingAll ? 'animate-spin' : ''} /> {syncingAll ? 'Syncing…' : 'Sync all'}
          </button>
          {isAdmin && needsSetup && (
            <button className="btn-primary text-sm flex items-center gap-1.5" onClick={() => setShowSetup(true)}
              title="Map every unmapped stage from the suggestions and sync everyone">
              <ListChecks size={13} /> Set up all clients
            </button>
          )}
          {isAdmin && (
            <button className="btn-ghost text-sm flex items-center gap-1.5" onClick={() => setShowSettings(true)}>
              <Settings size={13} /> Settings
            </button>
          )}
        </div>
      </div>

      {overview && live.length > 0 && (
        <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
          {live.length} client{live.length === 1 ? '' : 's'} ·{' '}
          <span style={{ color: healthy === live.length ? 'var(--green)' : 'var(--text)' }}>{healthy} syncing normally</span>
          {failing > 0 && <> · <span style={{ color: 'var(--red)' }}>{failing} need{failing === 1 ? 's' : ''} attention (sync failing, stale or never run)</span></>}
          {unmapped > 0 && <> · <span style={{ color: 'var(--yellow)' }}>{unmapped} with stages still to map</span></>}
        </p>
      )}

      <BillingAlerts variant="panel" side={side} />

      {syncNote && (
        <p className="text-xs px-3 py-2 rounded-lg" style={{ background: 'var(--surface-2)', color: 'var(--text-muted)' }}>{syncNote}</p>
      )}
      {error && <ErrorNote message={error} />}
      {!overview && !error && <Spinner label="Loading the Lead Tracker…" />}

      {overview && view === 'clients' && (
        <ClientOverview
          data={overview}
          isAdmin={isAdmin}
          syncingId={syncingId}
          onOpenClient={(id) => { setFilters({ clientId: id }); setView('leads'); }}
          onSync={syncOne}
          onMap={(id) => setMapping({ id, name: overview.clients.find((c) => c.clientId === id)?.name ?? 'Client' })}
        />
      )}

      {overview && view === 'leads' && (
        <LeadPool
          isAdmin={isAdmin}
          filters={filters}
          onFilters={setFilters}
          onOpenLead={setDrawerLeadId}
          refreshKey={refreshKey}
          syncingId={syncingId}
          onSync={syncOne}
          onMap={(id) => setMapping({ id, name: overview.clients.find((c) => c.clientId === id)?.name ?? 'Client' })}
          side={side}
        />
      )}

      {drawerLeadId !== null && <LeadDrawer key={drawerLeadId} leadId={drawerLeadId} onClose={() => setDrawerLeadId(null)} />}
      {isAdmin && mapping && (
        <StageMappingPanel
          clientId={mapping.id}
          clientName={mapping.name}
          onClose={() => setMapping(null)}
          onChanged={() => { reload(); setRefreshKey((k) => k + 1); }}
        />
      )}
      {isAdmin && showSetup && (
        <SetupAllPanel
          side={side}
          onClose={() => setShowSetup(false)}
          onDone={() => { reload(); setRefreshKey((k) => k + 1); setSyncingAll(true); }}
        />
      )}
      {isAdmin && showSettings && (
        <SettingsPanel onClose={() => setShowSettings(false)} onSaved={() => { reload(); setRefreshKey((k) => k + 1); }} />
      )}
    </div>
    </SideContext.Provider>
  );
}
