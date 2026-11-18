'use client';
import { useEffect, useState, useCallback } from 'react';
import { useSession } from 'next-auth/react';
import { useRouter, useParams } from 'next/navigation';
import Link from 'next/link';
import { Client, Quote, PipelineStats } from '@/types';
import { calcMetrics } from '@/lib/metrics';
import { adAccountLink } from '@/lib/adAccountLink';
import { WORDS, sideOf } from '@/lib/side';
import {
  ArrowLeft, RefreshCw, ExternalLink, FileText,
  TrendingUp, Users, PhoneCall, Home, XCircle, DollarSign,
  Plus, CheckCircle, Clock, Settings, Target, BarChart2, Zap,
  MousePointerClick, Eye, Activity, AlertTriangle, Pencil, Trash2, Award, GraduationCap,
} from 'lucide-react';
import AppointmentDispositionModal from '@/components/AppointmentDispositionModal';
import EditClientModal from '@/components/EditClientModal';
import CallNotesSection from '@/components/CallNotesSection';

// ─── Small reusable components ────────────────────────────────────────────────

function SectionHeader({ icon, title, badge, action }: { icon: React.ReactNode; title: string; badge?: string; action?: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between mb-5">
      <div className="flex items-center gap-3">
        <div className="w-8 h-8 rounded-lg flex items-center justify-center" style={{ background: 'var(--accent)22' }}>
          <span style={{ color: 'var(--accent)' }}>{icon}</span>
        </div>
        <h2 className="font-semibold text-lg">{title}</h2>
        {badge && (
          <span className="text-xs px-2 py-0.5 rounded-full font-medium" style={{ background: 'var(--surface-2)', color: 'var(--text-muted)' }}>
            {badge}
          </span>
        )}
      </div>
      {action}
    </div>
  );
}

function daysSince(dateStr: string): number {
  return Math.floor((Date.now() - new Date(dateStr).getTime()) / 86400000);
}

function fmtLastLead(dateStr: string | null): string {
  if (!dateStr) return 'Never';
  const days = daysSince(dateStr);
  if (days <= 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days < 14) return `${days}d ago`;
  return `${Math.floor(days / 7)}w ago`;
}

function StatCard({ label, value, sub, color, icon }: {
  label: string; value: string; sub?: string; color?: string; icon?: React.ReactNode;
}) {
  return (
    <div className="card p-4 flex flex-col gap-1">
      {icon && <span style={{ color: color ?? 'var(--text-muted)' }}>{icon}</span>}
      <p className="text-xs font-medium uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>{label}</p>
      <p className="text-2xl font-bold leading-none" style={{ color: color ?? 'var(--text)' }}>{value}</p>
      {sub && <p className="text-xs" style={{ color: 'var(--text-muted)' }}>{sub}</p>}
    </div>
  );
}

function HeroStat({ label, value, sub, color }: { label: string; value: string; sub?: string; color?: string }) {
  return (
    <div className="card p-6 text-center">
      <p className="text-xs font-semibold uppercase tracking-widest mb-2" style={{ color: 'var(--text-muted)' }}>{label}</p>
      <p className="text-4xl font-black leading-none mb-1" style={{ color: color ?? 'var(--accent)' }}>{value}</p>
      {sub && <p className="text-xs mt-2" style={{ color: 'var(--text-muted)' }}>{sub}</p>}
    </div>
  );
}

function FunnelBar({ label, count, max, color, icon, rate }: {
  label: string; count: number; max: number; color: string; icon: React.ReactNode; rate?: string;
}) {
  const pct = max > 0 ? Math.round((count / max) * 100) : 0;
  return (
    <div className="card-2 p-4">
      <div className="flex items-center justify-between mb-2">
        <div className="flex items-center gap-2">
          <span style={{ color }}>{icon}</span>
          <span className="text-sm font-medium">{label}</span>
        </div>
        <span className="text-xl font-bold">{count}</span>
      </div>
      <div className="h-1.5 rounded-full" style={{ background: 'var(--border)' }}>
        <div className="h-1.5 rounded-full transition-all duration-500" style={{ width: `${pct}%`, background: color }} />
      </div>
      {rate && <p className="text-xs mt-1.5 text-right" style={{ color: 'var(--text-muted)' }}>{rate}</p>}
    </div>
  );
}

function RatePill({ label, value, color, sub }: { label: string; value: string; color?: string; sub?: string }) {
  return (
    <div className="card-2 px-4 py-3 text-center">
      <p className="text-xl font-bold" style={{ color: color ?? 'var(--accent)' }}>{value}</p>
      <p className="text-xs mt-0.5 font-medium" style={{ color: 'var(--text-muted)' }}>{label}</p>
      {sub && <p className="text-xs mt-0.5 opacity-60" style={{ color: 'var(--text-muted)' }}>{sub}</p>}
    </div>
  );
}

const STATUS_COLORS: Record<string, string> = { open: '#f59e0b', closed: '#22c55e', lost: '#ef4444' };
const STATUS_ICONS: Record<string, React.ReactNode> = {
  open: <Clock size={12} />, closed: <CheckCircle size={12} />, lost: <XCircle size={12} />,
};

// ─── Page ─────────────────────────────────────────────────────────────────────
export default function ClientDashboardPage() {
  const { data: session, status } = useSession();
  const router = useRouter();
  const params = useParams();
  const clientId = params.clientId as string;

  const [client, setClient] = useState<Client | null>(null);
  const [pipeline, setPipeline] = useState<PipelineStats>({ leads: 0, contacted: 0, unqualified: 0, phone: 0, inhome: 0, noShow: 0 });
  const [quotes, setQuotes] = useState<Quote[]>([]);
  const [metaStats, setMetaStats] = useState<{
    spend: number; impressions: number; clicks: number; ctr: number; cpc: number; reach: number; frequency: number;
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [lastSynced, setLastSynced] = useState<Date | null>(null);
  const [showQuote, setShowQuote] = useState(false);
  const [editingQuote, setEditingQuote] = useState<Quote | null>(null);
  const [showEdit, setShowEdit] = useState(false);
  const [closingQuote, setClosingQuote] = useState<{ id: number; closedBy: string } | null>(null);

  type Issue = { id: number; client_id: number; date: string; issue: string; solution: string | null; status: 'open' | 'resolved' };
  const [issues, setIssues] = useState<Issue[]>([]);
  const [issueForm, setIssueForm] = useState<{ id?: number; date: string; issue: string; solution: string; status: 'open' | 'resolved' } | null>(null);

  type AdPerfRow = { adId: string; adName: string; spend: number; leads: number; cpl: number | null; impressions: number; clicks: number; lastLeadAt: string | null };
  const [adPerformance, setAdPerformance] = useState<AdPerfRow[]>([]);
  const [loadingAdPerf, setLoadingAdPerf] = useState(false);
  // Admin-only: why Meta/GHL data is missing or stale. The API only sends these
  // to admins — a client viewing their own dashboard never sees agency internals.
  const [syncIssues, setSyncIssues] = useState<{ meta: string | null; ghl: string | null } | null>(null);
  const [adPerfError, setAdPerfError] = useState<string | null>(null);

  const user = session?.user as any;
  const isAdmin = user?.role === 'admin';

  useEffect(() => {
    if (status === 'unauthenticated') router.push('/login');
  }, [status, router]);

  const load = useCallback(async () => {
    if (status !== 'authenticated') return;
    const [cRes, qRes, iRes] = await Promise.all([
      fetch(`/api/clients/${clientId}`),
      fetch(`/api/clients/${clientId}/quotes`),
      fetch(`/api/clients/${clientId}/issues`),
    ]);
    if (!cRes.ok) { router.push('/dashboard'); return; }
    const [c, q, i] = await Promise.all([cRes.json(), qRes.json(), iRes.json()]);
    setClient(c);
    setQuotes(Array.isArray(q) ? q : []);
    setIssues(Array.isArray(i) ? i : []);
    setLoading(false);
  }, [clientId, status, router]);

  // force: the Sync button skips the 10-minute Meta cache (a failed refresh still shows Meta's last good figure)
  const syncGHL = useCallback(async (force = false) => {
    setSyncing(true);
    const res = await fetch(`/api/clients/${clientId}/ghl${force === true ? '?refresh=1' : ''}`);
    if (res.ok) {
      const data = await res.json();
      setPipeline(data.pipeline ?? data);
      if (data.metaStats) setMetaStats(data.metaStats);
      setSyncIssues(data.syncIssues ?? null);
      setLastSynced(new Date());
    }
    setSyncing(false);
  }, [clientId]);

  const loadAdPerformance = useCallback(async (force = false) => {
    setLoadingAdPerf(true);
    const res = await fetch(`/api/clients/${clientId}/ad-performance${force === true ? '?refresh=1' : ''}`);
    if (res.ok) {
      const data = await res.json();
      setAdPerformance(data.ads ?? []);
      setAdPerfError(data.error ?? null);
    }
    setLoadingAdPerf(false);
  }, [clientId]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => { if (client) syncGHL(); }, [client?.id, syncGHL]);
  useEffect(() => { if (client) loadAdPerformance(); }, [client?.id, loadAdPerformance]);
  useEffect(() => {
    const interval = setInterval(syncGHL, 60 * 60 * 1000);
    return () => clearInterval(interval);
  }, [syncGHL]);

  if (loading || !client) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <p className="text-sm" style={{ color: 'var(--text-muted)' }}>Loading…</p>
      </div>
    );
  }

  const m = calcMetrics(client, quotes, pipeline);
  const totalLeads = Math.max(pipeline.leads, 1);

  // Use live Meta spend if available, else fall through to calcMetrics
  const adSpend = metaStats?.spend ?? m.totalAdSpend;
  const totalCost = adSpend + m.totalRetainer;
  const roi = totalCost > 0 ? ((m.totalRevenue - totalCost) / totalCost) * 100 : 0;
  const roas = adSpend > 0 ? m.totalRevenue / adSpend : 0;
  const cpl = pipeline.leads > 0 ? adSpend / pipeline.leads : 0;
  // ALF (assisted living / memory care) counts TOURS where AV counts in-home estimates: `inhome` is the
  // number of tours booked, and a tour is completed unless it sits in a No-Show or Rescheduled stage.
  const side = sideOf(client);
  const alf = side === 'alf';
  const words = WORDS[side];
  const toursBooked = pipeline.inhome || 0;
  const toursCompleted = Math.max(0, toursBooked - (pipeline.noShow || 0));
  // AV: ad spend per booked in-home estimate. ALF: per COMPLETED tour — what a facility is promised.
  const cpih = alf
    ? (toursCompleted > 0 ? adSpend / toursCompleted : 0)
    : (pipeline.inhome || 0) > 0 ? adSpend / (pipeline.inhome || 0) : 0;

  const totalQuoted = quotes.reduce((s, q) => s + q.value, 0);
  const openValue = quotes.filter(q => q.status === 'open').reduce((s, q) => s + q.value, 0);
  const closedValue = quotes.filter(q => q.status === 'closed').reduce((s, q) => s + q.value, 0);
  const openQuotes = quotes.filter(q => q.status === 'open');

  async function updateQuoteStatus(quoteId: number, status: string, notes?: string) {
    const body: any = { status };
    if (notes !== undefined) body.notes = notes;
    const res = await fetch(`/api/clients/${clientId}/quotes/${quoteId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (res.ok) {
      const updated = await res.json();
      setQuotes(prev => prev.map(q => q.id === quoteId ? updated : q));
    }
    setClosingQuote(null);
  }

  return (
    <div className="min-h-screen" style={{ background: 'var(--background)' }}>
      {/* Nav */}
      <nav className="border-b px-6 py-4 flex items-center justify-between sticky top-0 z-10"
        style={{ borderColor: 'var(--border)', background: 'var(--surface)' }}>
        <div className="flex items-center gap-4">
          {isAdmin && (
            <>
              <Link href="/dashboard" className="flex items-center gap-1.5 text-sm hover:opacity-70 transition-opacity"
                style={{ color: 'var(--text-muted)' }}>
                <ArrowLeft size={14} /> All Clients
              </Link>
              <span style={{ color: 'var(--border)' }}>|</span>
            </>
          )}
          <div className="flex items-center gap-2">
            <div className="w-7 h-7 rounded-md flex items-center justify-center text-white font-bold text-xs"
              style={{ background: 'var(--accent)' }}>
              {client.name.charAt(0).toUpperCase()}
            </div>
            <span className="font-semibold">{client.name}</span>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <a href="https://young-steed-8fc.notion.site/Merova-Mini-Course-390210a0a30381b98a63eeac6c325f12"
            target="_blank" rel="noopener noreferrer"
            className="btn-ghost text-sm flex items-center gap-2">
            <GraduationCap size={14} /> Mini Course
          </a>
          {client.contract_url && (
            <a href={client.contract_url} target="_blank" rel="noopener noreferrer"
              className="btn-ghost text-sm flex items-center gap-2">
              <FileText size={14} /> Contract
            </a>
          )}
          {isAdmin && (
            <>
              <button onClick={() => { syncGHL(true); loadAdPerformance(true); }} className="btn-ghost text-sm flex items-center gap-2" disabled={syncing}>
                <RefreshCw size={14} className={syncing ? 'animate-spin' : ''} />
                {syncing ? 'Syncing…' : 'Sync GHL'}
              </button>
              <button onClick={() => setShowEdit(true)} className="btn-ghost text-sm flex items-center gap-2">
                <Settings size={14} /> Edit
              </button>
            </>
          )}
        </div>
      </nav>

      <div className="max-w-6xl mx-auto px-6 py-8 space-y-10">

        {/* Admin-only: why this page might be missing or showing stale Meta/GHL numbers */}
        {isAdmin && (syncIssues?.meta || syncIssues?.ghl || adPerfError) && (
          <div className="card p-4 flex items-start gap-3" style={{ borderColor: 'var(--red)' }}>
            <AlertTriangle size={16} className="shrink-0 mt-0.5" style={{ color: 'var(--red)' }} />
            <div className="min-w-0">
              <p className="text-sm font-semibold" style={{ color: 'var(--red)' }}>Not everything on this page is syncing (only admins see this)</p>
              <ul className="text-xs mt-1.5 space-y-1" style={{ color: 'var(--text-muted)' }}>
                {(syncIssues?.meta || adPerfError) && <li><strong style={{ color: 'var(--text)' }}>Meta:</strong> {syncIssues?.meta || adPerfError} The Meta figures below may be missing or out of date until this is fixed — the Meta Health tab on Client Success says what's wrong and how to fix it.</li>}
                {syncIssues?.ghl && <li><strong style={{ color: 'var(--text)' }}>GoHighLevel:</strong> {syncIssues.ghl}</li>}
              </ul>
            </div>
          </div>
        )}

        {/* ─── Partnership Overview Card (everyone sees this) ──────────── */}
        <section className="card p-6">
          <div className="flex items-center justify-between mb-5">
            <div className="flex items-center gap-3">
              <div className="w-8 h-8 rounded-lg flex items-center justify-center" style={{ background: 'var(--accent)22' }}>
                <span style={{ color: 'var(--accent)' }}><Users size={15} /></span>
              </div>
              <h2 className="font-semibold text-lg">Your Partnership</h2>
            </div>
          </div>

          <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-5">
            {isAdmin ? (
              client.start_date && (
                <div>
                  <p className="text-xs font-medium uppercase tracking-wide mb-1" style={{ color: 'var(--text-muted)' }}>Partner Since</p>
                  <p className="font-semibold">{new Date(client.start_date).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}</p>
                  <p className="text-xs mt-0.5" style={{ color: 'var(--accent)' }}>{m.daysTogether} days together</p>
                </div>
              )
            ) : (
              (client.date_launched || client.start_date) && (
                <div>
                  <p className="text-xs font-medium uppercase tracking-wide mb-1" style={{ color: 'var(--text-muted)' }}>Launched</p>
                  <p className="font-semibold">
                    {new Date(client.date_launched || client.start_date).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}
                  </p>
                  <p className="text-xs mt-0.5" style={{ color: 'var(--accent)' }}>
                    {Math.max(0, Math.floor((Date.now() - new Date(client.date_launched || client.start_date).getTime()) / 86400000))} days live
                  </p>
                </div>
              )
            )}

            <div>
              <p className="text-xs font-medium uppercase tracking-wide mb-1" style={{ color: 'var(--text-muted)' }}>Next Billing</p>
              {client.rebilling_date ? (
                <p className="font-semibold" style={{ color: 'var(--yellow)' }}>
                  {new Date(client.rebilling_date).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}
                </p>
              ) : (
                <p className="text-sm" style={{ color: 'var(--text-muted)' }}>Not set</p>
              )}
            </div>

            <div>
              <p className="text-xs font-medium uppercase tracking-wide mb-1" style={{ color: 'var(--text-muted)' }}>Monthly Retainer</p>
              <p className="font-semibold">{client.retainer_price != null ? `$${client.retainer_price.toLocaleString()}/mo` : '🔒 Hidden'}</p>
            </div>
            <div>
              <p className="text-xs font-medium uppercase tracking-wide mb-1" style={{ color: 'var(--text-muted)' }}>Status</p>
              <p className="font-semibold" style={{ color: 'var(--green)' }}>Active</p>
            </div>
          </div>

          <div className="flex flex-wrap gap-3">
            {client.contract_url ? (
              <a href={client.contract_url} target="_blank" rel="noopener noreferrer"
                className="btn-ghost text-sm flex items-center gap-2">
                <FileText size={14} /> View Service Agreement
              </a>
            ) : (
              <div className="flex items-center gap-2 text-sm px-3 py-2 rounded-lg border"
                style={{ color: 'var(--text-muted)', borderColor: 'var(--border)', borderStyle: 'dashed' }}>
                <FileText size={14} /> Contract not uploaded yet
              </div>
            )}
            {/* The saved link if there is one, otherwise Ads Manager for the connected Meta account — same rule the activity log uses */}
            {adAccountLink(client) && (
              <a href={adAccountLink(client)!} target="_blank" rel="noopener noreferrer"
                className="btn-ghost text-sm flex items-center gap-2">
                <ExternalLink size={14} /> View Ad Account
              </a>
            )}
          </div>
        </section>

        {/* ─── SECTION 1: Ad Performance ────────────────────────────────── */}
        {(isAdmin || adSpend > 0 || metaStats) && (
          <section>
            <SectionHeader icon={<BarChart2 size={15} />} title="Ad Performance"
              badge={metaStats ? 'Live from Meta' : client.daily_ad_spend > 0 ? 'Estimated' : 'Manual'} />
            <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
              <StatCard
                label="Ad Spend"
                value={`$${Math.round(adSpend).toLocaleString()}`}
                sub={metaStats ? 'since partnership start' : client.daily_ad_spend > 0 ? `$${client.daily_ad_spend}/day` : 'manual'}
                color="var(--accent)"
                icon={<DollarSign size={14} />}
              />
              <StatCard
                label="CPL"
                value={cpl > 0 ? `$${Math.round(cpl).toLocaleString()}` : '—'}
                sub="cost per lead"
                icon={<Target size={14} />}
              />
              <StatCard
                label={words.costPerBooked}
                value={cpih > 0 ? `$${Math.round(cpih).toLocaleString()}` : '—'}
                sub={alf ? `cost per completed tour (${toursCompleted})` : `cost per in-home est. (${pipeline.inhome || 0})`}
                icon={<Home size={14} />}
              />
              {metaStats ? (
                <>
                  <StatCard
                    label="Impressions"
                    value={metaStats.impressions.toLocaleString()}
                    sub="total ad views"
                    icon={<Eye size={14} />}
                  />
                  <StatCard
                    label="Clicks"
                    value={metaStats.clicks.toLocaleString()}
                    sub="link clicks"
                    icon={<MousePointerClick size={14} />}
                  />
                  <StatCard
                    label="CTR"
                    value={`${metaStats.ctr.toFixed(2)}%`}
                    sub="click-through rate"
                    color={metaStats.ctr >= 1 ? 'var(--green)' : metaStats.ctr >= 0.5 ? 'var(--yellow)' : 'var(--red)'}
                    icon={<Activity size={14} />}
                  />
                  <StatCard
                    label="CPC"
                    value={`$${metaStats.cpc.toFixed(2)}`}
                    sub="cost per click"
                    icon={<Zap size={14} />}
                  />
                </>
              ) : isAdmin && (
                <div className="col-span-4 card p-4 flex items-center justify-center text-sm"
                  style={{ color: 'var(--text-muted)', borderStyle: 'dashed' }}>
                  {syncIssues?.meta
                    ? 'Meta is connected but not syncing right now — see the notice at the top of this page.'
                    : 'Connect Meta Ads in Edit → to see live impressions, clicks, CTR & CPC'}
                </div>
              )}
            </div>
          </section>
        )}

        {/* ─── SECTION 1b: Ad Creative Performance ──────────────────────── */}
        {metaStats && (isAdmin || adPerformance.length > 0) && (
          <section>
            <SectionHeader icon={<Award size={15} />} title="Ad Creative Performance"
              badge="Top 5 by CPL" />
            {loadingAdPerf ? (
              <div className="card p-6 text-center text-sm" style={{ color: 'var(--text-muted)' }}>Loading ad performance…</div>
            ) : adPerformance.length === 0 ? (
              <div className="card p-6 text-center text-sm" style={{ color: 'var(--text-muted)' }}>
                {isAdmin && adPerfError ? `Couldn't load per-ad data — ${adPerfError}` : 'No per-ad spend in this window yet.'}
              </div>
            ) : (
              <div className="card overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr style={{ background: 'var(--surface-2)', borderBottom: '1px solid var(--border)' }}>
                        {['Ad', 'Spend', 'Leads', 'CPL', 'Last Lead', 'Clicks'].map(h => (
                          <th key={h} className="text-left px-4 py-2.5 text-xs font-semibold uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>{h}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {adPerformance.slice(0, 5).map((a, i, arr) => (
                        <tr key={a.adId} style={{ borderBottom: i < arr.length - 1 ? '1px solid var(--border)' : 'none' }}>
                          <td className="px-4 py-2.5 font-medium max-w-xs truncate" title={a.adName}>{a.adName}</td>
                          <td className="px-4 py-2.5" style={{ color: 'var(--text-muted)' }}>${Math.round(a.spend).toLocaleString()}</td>
                          <td className="px-4 py-2.5 text-center">{a.leads}</td>
                          <td className="px-4 py-2.5 font-semibold" style={{
                            color: a.cpl == null ? 'var(--red)' : a.cpl <= 50 ? 'var(--green)' : a.cpl <= 150 ? 'var(--yellow)' : 'var(--red)',
                          }}>
                            {a.cpl != null ? `$${Math.round(a.cpl)}` : 'No leads yet'}
                          </td>
                          <td className="px-4 py-2.5 font-medium" style={{
                            color: !a.lastLeadAt ? 'var(--red)' : daysSince(a.lastLeadAt) >= 7 ? 'var(--red)' : daysSince(a.lastLeadAt) >= 3 ? 'var(--yellow)' : 'var(--green)',
                          }}>
                            {fmtLastLead(a.lastLeadAt)}
                          </td>
                          <td className="px-4 py-2.5 text-center" style={{ color: 'var(--text-muted)' }}>{a.clicks}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <div className="px-4 py-2.5 text-xs" style={{ color: 'var(--text-muted)', borderTop: '1px solid var(--border)', background: 'var(--surface-2)' }}>
                  Showing top {Math.min(5, adPerformance.length)} of {adPerformance.length} ads, best CPL → worst. "Last Lead" in red (7+ days, or never) flags creative that's likely gone stale — good candidates to pause or swap.
                </div>
              </div>
            )}
          </section>
        )}

        {/* ─── SECTION 2: Follow-up Pipeline ───────────────────────────── */}
        <section>
          <SectionHeader icon={<TrendingUp size={15} />} title="Backend Follow-up"
            badge={lastSynced ? `Synced ${lastSynced.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : 'From GHL'} />
          <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-3 mb-4">
            <FunnelBar label="Leads Generated" count={pipeline.leads} max={totalLeads} color="var(--accent)"
              icon={<Users size={14} />} />
            <FunnelBar label="Contacted" count={pipeline.contacted} max={totalLeads} color="#a78bfa"
              icon={<PhoneCall size={14} />}
              rate={pipeline.leads > 0 ? `${((pipeline.contacted / pipeline.leads) * 100).toFixed(1)}% contact rate` : undefined} />
            {alf ? (
              <>
                <FunnelBar label={words.booked} count={toursBooked} max={totalLeads} color="var(--yellow)"
                  icon={<Home size={14} />}
                  rate={pipeline.leads > 0 ? `${((toursBooked / pipeline.leads) * 100).toFixed(1)}% of leads` : undefined} />
                <FunnelBar label={words.shows} count={toursCompleted} max={totalLeads} color="var(--green)"
                  icon={<CheckCircle size={14} />}
                  rate={toursBooked > 0 ? `${((toursCompleted / toursBooked) * 100).toFixed(1)}% of booked` : undefined} />
              </>
            ) : (
              <>
                <FunnelBar label="Phone Booked" count={pipeline.phone} max={totalLeads} color="var(--yellow)"
                  icon={<PhoneCall size={14} />}
                  rate={pipeline.leads > 0 ? `${((pipeline.phone / pipeline.leads) * 100).toFixed(1)}% of leads` : undefined} />
                <FunnelBar label="In-Home Booked" count={pipeline.inhome} max={totalLeads} color="var(--green)"
                  icon={<Home size={14} />}
                  rate={pipeline.phone > 0 ? `${((pipeline.inhome / pipeline.phone) * 100).toFixed(1)}% of booked` : undefined} />
              </>
            )}
            <FunnelBar label="Unqualified" count={pipeline.unqualified} max={totalLeads} color="var(--red)"
              icon={<XCircle size={14} />} />
          </div>
          {/* Conversion rate pills */}
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <RatePill label="Contact Rate" value={`${m.contactRate.toFixed(1)}%`}
              color={m.contactRate >= 50 ? 'var(--green)' : 'var(--yellow)'}
              sub={alf ? 'contacted + tours booked / leads' : `contacted + phone + in-home / leads`} />
            <RatePill label={alf ? 'Lead → Tour' : 'Lead → Appointment'} value={`${m.leadToApptRate.toFixed(1)}%`}
              color={m.leadToApptRate >= 20 ? 'var(--green)' : 'var(--yellow)'}
              sub={alf ? `${m.totalAppointments} tours booked` : `${m.totalAppointments} appts (phone + in-home)`} />
            {alf ? (
              <RatePill label="Tour Completion" value={toursBooked > 0 ? `${((toursCompleted / toursBooked) * 100).toFixed(1)}%` : '—'}
                color={toursBooked > 0 && toursCompleted / toursBooked >= 0.8 ? 'var(--green)' : 'var(--yellow)'}
                sub="of booked tours" />
            ) : (
              <RatePill label="Appointment → Close" value={`${m.apptToCloseRate.toFixed(1)}%`}
                color={m.apptToCloseRate >= 30 ? 'var(--green)' : 'var(--yellow)'}
                sub={`${m.closedDeals} closed of ${m.totalAppointments} appts`} />
            )}
          </div>
        </section>

        {/* ─── SECTION 3 (ALF): Tour Results ───────────────────────────── */}
        {alf && (
          <section>
            <SectionHeader icon={<DollarSign size={15} />} title="Tour Results" />
            <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-3">
              <StatCard label="Ad Spend" value={`$${Math.round(adSpend).toLocaleString()}`}
                sub={metaStats ? 'live from Meta' : 'estimated'} color="var(--accent)" icon={<DollarSign size={14} />} />
              <StatCard label="Cost Per Lead" value={cpl > 0 ? `$${Math.round(cpl).toLocaleString()}` : '—'}
                sub={pipeline.leads > 0 ? `${pipeline.leads} leads` : 'no leads yet'} icon={<DollarSign size={14} />} />
              <StatCard label={words.appointments} value={String(toursBooked)}
                sub={pipeline.leads > 0 ? `${((toursBooked / pipeline.leads) * 100).toFixed(1)}% of leads` : 'no leads yet'}
                color="var(--yellow)" icon={<Home size={14} />} />
              <StatCard label={words.shows} value={String(toursCompleted)}
                sub={`${Math.max(0, toursBooked - toursCompleted)} marked No-Show / Rescheduled`}
                color="var(--green)" icon={<CheckCircle size={14} />} />
              <StatCard label={words.costPer} value={cpih > 0 ? `$${Math.round(cpih).toLocaleString()}` : '—'}
                sub={words.costPerHint} icon={<Target size={14} />} />
            </div>
            <p className="text-xs mt-3" style={{ color: 'var(--text-muted)' }}>{words.showsHint}</p>
          </section>
        )}

        {/* ─── SECTION 3: Sales ────────────────────────────────────────── */}
        {!alf && (
        <section>
          <div className="flex items-center justify-between mb-5">
            <div className="flex items-center gap-3">
              <div className="w-8 h-8 rounded-lg flex items-center justify-center" style={{ background: 'var(--accent)22' }}>
                <DollarSign size={15} style={{ color: 'var(--accent)' }} />
              </div>
              <h2 className="font-semibold text-lg">Sales Results</h2>
            </div>
            <button onClick={() => { setEditingQuote(null); setShowQuote(true); }}
              className="btn-primary text-sm flex items-center gap-2">
              <Plus size={14} /> Disposition Appointment
            </button>
          </div>

          {/* Sales summary stats */}
          <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3 mb-5">
            <StatCard
              label="Potential Revenue"
              value={`$${openValue.toLocaleString()}`}
              sub={`${openQuotes.length} open quote${openQuotes.length !== 1 ? 's' : ''}`}
              color="var(--yellow)"
              icon={<TrendingUp size={14} />}
            />
            <StatCard
              label="Revenue Closed"
              value={`$${closedValue.toLocaleString()}`}
              sub={`${m.closedDeals} job${m.closedDeals !== 1 ? 's' : ''} won`}
              color="var(--green)"
              icon={<CheckCircle size={14} />}
            />
            <StatCard
              label="Total Quoted"
              value={`$${totalQuoted.toLocaleString()}`}
              sub={`across ${quotes.length} quote${quotes.length !== 1 ? 's' : ''}`}
              icon={<FileText size={14} />}
            />
            <StatCard
              label="Close Rate"
              value={`${m.closeRateByCount.toFixed(1)}%`}
              sub={`${m.closeRateByValue.toFixed(1)}% by value`}
              color={m.closeRateByCount >= 30 ? 'var(--green)' : 'var(--yellow)'}
              icon={<Target size={14} />}
            />
            <StatCard
              label="Ad Spend"
              value={`$${Math.round(adSpend).toLocaleString()}`}
              sub={metaStats ? 'live from Meta' : 'estimated'}
              color="var(--accent)"
              icon={<DollarSign size={14} />}
            />
            <StatCard
              label="Cost Per Lead"
              value={cpl > 0 ? `$${Math.round(cpl).toLocaleString()}` : '—'}
              sub={pipeline.leads > 0 ? `${pipeline.leads} leads` : 'no leads yet'}
              color={cpl > 0 && cpl <= 50 ? 'var(--green)' : cpl > 50 && cpl <= 150 ? 'var(--yellow)' : cpl > 150 ? 'var(--red)' : undefined}
              icon={<DollarSign size={14} />}
            />
          </div>

          {quotes.length === 0 ? (
            <div className="card p-10 text-center">
              <FileText size={28} className="mx-auto mb-2" style={{ color: 'var(--text-muted)' }} />
              <p style={{ color: 'var(--text-muted)' }}>No appointments dispositioned yet. Add your first one above.</p>
            </div>
          ) : (
            <div className="card overflow-hidden">
              <table className="w-full text-sm">
                <thead>
                  <tr style={{ borderBottom: '1px solid var(--border)', background: 'var(--surface-2)' }}>
                    <th className="text-left px-4 py-3 font-medium" style={{ color: 'var(--text-muted)' }}>Customer</th>
                    <th className="text-right px-4 py-3 font-medium" style={{ color: 'var(--text-muted)' }}>Value</th>
                    <th className="text-left px-4 py-3 font-medium" style={{ color: 'var(--text-muted)' }}>Status</th>
                    <th className="text-left px-4 py-3 font-medium" style={{ color: 'var(--text-muted)' }}>Notes</th>
                    <th className="text-left px-4 py-3 font-medium" style={{ color: 'var(--text-muted)' }}>Date</th>
                    <th className="px-4 py-3" />
                  </tr>
                </thead>
                <tbody>
                  {quotes.map((q, i) => (
                    <tr key={q.id}
                      style={{ borderBottom: i < quotes.length - 1 ? '1px solid var(--border)' : 'none' }}
                      className="hover:bg-[var(--surface-2)] transition-colors">
                      <td className="px-4 py-3 font-medium">{q.customer_name}</td>
                      <td className="px-4 py-3 text-right font-semibold"
                        style={{ color: q.status === 'closed' ? 'var(--green)' : 'var(--text)' }}>
                        ${q.value.toLocaleString()}
                      </td>
                      <td className="px-4 py-3">
                        {!isAdmin ? (
                          closingQuote?.id === q.id ? (
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <input
                                autoFocus
                                placeholder="Closed by (optional)"
                                className="input text-xs py-1 px-2 w-36"
                                value={closingQuote.closedBy}
                                onChange={e => setClosingQuote({ id: q.id, closedBy: e.target.value })}
                                onKeyDown={e => {
                                  if (e.key === 'Enter') updateQuoteStatus(q.id, 'closed', closingQuote.closedBy || undefined);
                                  if (e.key === 'Escape') setClosingQuote(null);
                                }}
                              />
                              <button onClick={() => updateQuoteStatus(q.id, 'closed', closingQuote.closedBy || undefined)}
                                className="text-xs px-2 py-1 rounded" style={{ background: '#22c55e', color: '#fff' }}>
                                Save
                              </button>
                              <button onClick={() => setClosingQuote(null)} className="text-xs" style={{ color: 'var(--text-muted)' }}>✕</button>
                            </div>
                          ) : (
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium"
                                style={{ background: `${STATUS_COLORS[q.status]}22`, color: STATUS_COLORS[q.status] }}>
                                {STATUS_ICONS[q.status]} {q.status}
                              </span>
                              {q.status === 'open' && (
                                <>
                                  <button onClick={() => setClosingQuote({ id: q.id, closedBy: '' })}
                                    className="text-xs px-2 py-0.5 rounded border"
                                    style={{ color: '#22c55e', borderColor: '#22c55e33', background: '#22c55e11' }}>
                                    Mark Closed
                                  </button>
                                  <button onClick={() => updateQuoteStatus(q.id, 'lost')}
                                    className="text-xs px-2 py-0.5 rounded border"
                                    style={{ color: '#ef4444', borderColor: '#ef444433', background: '#ef444411' }}>
                                    Lost
                                  </button>
                                </>
                              )}
                            </div>
                          )
                        ) : (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium"
                            style={{ background: `${STATUS_COLORS[q.status]}22`, color: STATUS_COLORS[q.status] }}>
                            {STATUS_ICONS[q.status]} {q.status}
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3 max-w-[200px] truncate text-sm" style={{ color: 'var(--text-muted)' }}>
                        {q.notes || '—'}
                      </td>
                      <td className="px-4 py-3" style={{ color: 'var(--text-muted)' }}>
                        {new Date(q.created_at).toLocaleDateString()}
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-2 justify-end">
                          {q.drive_url && (
                            <a href={q.drive_url} target="_blank" rel="noopener noreferrer"
                              title="View quote" style={{ color: 'var(--text-muted)' }}
                              className="hover:text-[var(--accent)] transition-colors">
                              <ExternalLink size={13} />
                            </a>
                          )}
                          {isAdmin && (
                            <button onClick={() => { setEditingQuote(q); setShowQuote(true); }}
                              className="text-xs hover:opacity-70 transition-opacity"
                              style={{ color: 'var(--text-muted)' }}>
                              Edit
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
        )}


        {/* ─── SECTION 4: ROI / ROAS / CAC ─────────────────────────────── */}
        {!alf && (
        <section>
          <SectionHeader icon={<Zap size={15} />} title="Performance Summary" />
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <HeroStat
              label="Return on Investment"
              value={`${roi >= 0 ? '+' : ''}${roi.toFixed(1)}%`}
              sub={`$${Math.round(m.totalRevenue).toLocaleString()} revenue on $${Math.round(totalCost).toLocaleString()} invested`}
              color={roi >= 0 ? 'var(--green)' : 'var(--red)'}
            />
            <HeroStat
              label="Return on Ad Spend"
              value={`${roas.toFixed(2)}x`}
              sub={`$${roas.toFixed(2)} back for every $1 in ads`}
              color={roas >= 3 ? 'var(--green)' : roas >= 1 ? 'var(--yellow)' : 'var(--red)'}
            />
            <HeroStat
              label="Cost to Acquire Customer"
              value={m.cac > 0 ? `$${Math.round(m.cac).toLocaleString()}` : '—'}
              sub={m.cac > 0 ? `avg across ${m.closedDeals} customer${m.closedDeals !== 1 ? 's' : ''}` : 'No closed deals yet'}
            />
          </div>
          {/* Retainer context */}
          <div className="mt-3 flex flex-wrap gap-4 text-xs px-1" style={{ color: 'var(--text-muted)' }}>
            <span>Retainer <span className="font-semibold" style={{ color: 'var(--text)' }}>
              {client.retainer_price != null ? `$${client.retainer_price.toLocaleString()}/mo · $${Math.round(m.totalRetainer).toLocaleString()} total` : '🔒 Hidden'}
            </span></span>
            <span>Ad Spend <span className="font-semibold" style={{ color: 'var(--text)' }}>${Math.round(adSpend).toLocaleString()} total</span></span>
            <span>Total Invested <span className="font-semibold" style={{ color: 'var(--text)' }}>${Math.round(totalCost).toLocaleString()}</span></span>
          </div>
        </section>
        )}

        {/* ─── SECTION 5: Issues & Solutions ──────────────────────────── */}
        <section>
          <div className="flex items-center justify-between mb-5">
            <div className="flex items-center gap-3">
              <div className="w-8 h-8 rounded-lg flex items-center justify-center" style={{ background: 'var(--accent)22' }}>
                <AlertTriangle size={15} style={{ color: 'var(--accent)' }} />
              </div>
              <div>
                <h2 className="font-semibold text-lg">Current Issues & Solutions</h2>
                <p className="text-sm" style={{ color: 'var(--text-muted)' }}>Ongoing problems and how they're being addressed</p>
              </div>
            </div>
            {isAdmin && (
              <button
                className="btn-primary flex items-center gap-1.5 text-sm px-3 py-1.5"
                onClick={() => setIssueForm({ date: new Date().toISOString().slice(0, 10), issue: '', solution: '', status: 'open' })}
              >
                <Plus size={14} /> Add Issue
              </button>
            )}
          </div>

          {issues.length === 0 ? (
            <div className="card p-8 text-center" style={{ border: '1.5px dashed var(--border)' }}>
              <AlertTriangle size={24} className="mx-auto mb-2" style={{ color: 'var(--text-muted)' }} />
              <p className="text-sm font-medium" style={{ color: 'var(--text-muted)' }}>No issues logged</p>
            </div>
          ) : (
            <div className="space-y-3">
              {issues.map(item => (
                <div key={item.id} className="card p-4">
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 mb-1 flex-wrap">
                        <span className="text-xs font-medium px-2 py-0.5 rounded-full" style={{
                          background: item.status === 'resolved' ? 'rgba(34,197,94,0.12)' : 'rgba(239,68,68,0.12)',
                          color: item.status === 'resolved' ? 'var(--green)' : 'var(--red)',
                        }}>
                          {item.status === 'resolved' ? 'Resolved' : 'Open'}
                        </span>
                        <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
                          {new Date(item.date + 'T00:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}
                        </span>
                      </div>
                      <p className="font-medium text-sm mb-1">{item.issue}</p>
                      {item.solution && (
                        <p className="text-sm" style={{ color: 'var(--text-muted)' }}>
                          <span className="font-medium" style={{ color: 'var(--text)' }}>Solution: </span>
                          {item.solution}
                        </p>
                      )}
                    </div>
                    {isAdmin && (
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          className="p-1.5 rounded-lg hover:bg-[var(--surface-2)] transition-colors"
                          onClick={() => setIssueForm({ id: item.id, date: item.date, issue: item.issue, solution: item.solution ?? '', status: item.status })}
                          title="Edit"
                        >
                          <Pencil size={13} style={{ color: 'var(--text-muted)' }} />
                        </button>
                        <button
                          className="p-1.5 rounded-lg hover:bg-[var(--surface-2)] transition-colors"
                          onClick={async () => {
                            if (!confirm('Delete this issue?')) return;
                            await fetch(`/api/clients/${clientId}/issues/${item.id}`, { method: 'DELETE' });
                            setIssues(prev => prev.filter(x => x.id !== item.id));
                          }}
                          title="Delete"
                        >
                          <Trash2 size={13} style={{ color: 'var(--red)' }} />
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Add / Edit modal */}
          {issueForm && (
            <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.5)' }}>
              <div className="card p-6 w-full max-w-md space-y-4">
                <h3 className="font-semibold text-lg">{issueForm.id ? 'Edit Issue' : 'Add Issue'}</h3>
                <div>
                  <label className="block text-sm font-medium mb-1" style={{ color: 'var(--text-muted)' }}>Date</label>
                  <input type="date" className="input" value={issueForm.date}
                    onChange={e => setIssueForm(f => f && ({ ...f, date: e.target.value }))} />
                </div>
                <div>
                  <label className="block text-sm font-medium mb-1" style={{ color: 'var(--text-muted)' }}>Issue</label>
                  <textarea className="input" rows={3} placeholder="Describe the issue…" value={issueForm.issue}
                    onChange={e => setIssueForm(f => f && ({ ...f, issue: e.target.value }))} />
                </div>
                <div>
                  <label className="block text-sm font-medium mb-1" style={{ color: 'var(--text-muted)' }}>Solution / Action Taken</label>
                  <textarea className="input" rows={3} placeholder="How is it being addressed? (optional)" value={issueForm.solution}
                    onChange={e => setIssueForm(f => f && ({ ...f, solution: e.target.value }))} />
                </div>
                <div>
                  <label className="block text-sm font-medium mb-1" style={{ color: 'var(--text-muted)' }}>Status</label>
                  <select className="input" value={issueForm.status}
                    onChange={e => setIssueForm(f => f && ({ ...f, status: e.target.value as 'open' | 'resolved' }))}>
                    <option value="open">Open</option>
                    <option value="resolved">Resolved</option>
                  </select>
                </div>
                <div className="flex gap-2 pt-1">
                  <button className="btn-primary flex-1" onClick={async () => {
                    if (!issueForm.issue.trim()) return;
                    if (issueForm.id) {
                      const res = await fetch(`/api/clients/${clientId}/issues/${issueForm.id}`, {
                        method: 'PATCH',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ date: issueForm.date, issue: issueForm.issue, solution: issueForm.solution, status: issueForm.status }),
                      });
                      if (res.ok) { const updated = await res.json(); setIssues(prev => prev.map(x => x.id === updated.id ? updated : x)); }
                    } else {
                      const res = await fetch(`/api/clients/${clientId}/issues`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ date: issueForm.date, issue: issueForm.issue, solution: issueForm.solution, status: issueForm.status }),
                      });
                      if (res.ok) { const created = await res.json(); setIssues(prev => [created, ...prev]); }
                    }
                    setIssueForm(null);
                  }}>Save</button>
                  <button className="btn-secondary flex-1" onClick={() => setIssueForm(null)}>Cancel</button>
                </div>
              </div>
            </div>
          )}
        </section>

        {/* ─── SECTION 6: Call Notes ────────────────────────────────────── */}
        <section>
          <div className="flex items-center gap-3 mb-5">
            <div className="w-8 h-8 rounded-lg flex items-center justify-center" style={{ background: 'var(--accent)22' }}>
              <PhoneCall size={15} style={{ color: 'var(--accent)' }} />
            </div>
            <div>
              <h2 className="font-semibold text-lg">Call Notes & History</h2>
              <p className="text-sm" style={{ color: 'var(--text-muted)' }}>Sales, onboarding, launch & check-in summaries</p>
            </div>
          </div>
          <CallNotesSection clientId={Number(clientId)} isAdmin={isAdmin} />
        </section>

      </div>

      {showQuote && (
        <AppointmentDispositionModal
          clientId={clientId}
          quote={editingQuote}
          onClose={() => { setShowQuote(false); setEditingQuote(null); }}
          onSaved={(q) => {
            setQuotes((prev) => editingQuote ? prev.map((x) => (x.id === q.id ? q : x)) : [q, ...prev]);
            setShowQuote(false); setEditingQuote(null);
          }}
          onDeleted={(id) => {
            setQuotes((prev) => prev.filter((x) => x.id !== id));
            setShowQuote(false); setEditingQuote(null);
          }}
        />
      )}

      {showEdit && (
        <EditClientModal
          client={client}
          onClose={() => setShowEdit(false)}
          onSaved={(c) => { setClient(c); setShowEdit(false); }}
        />
      )}
    </div>
  );
}
