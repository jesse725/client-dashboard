'use client';
import { useEffect, useState, useCallback } from 'react';
import { useSession } from 'next-auth/react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import dynamic from 'next/dynamic';
import {
  DollarSign, TrendingUp, Users, Star, Phone, AlertTriangle, Target,
  CheckCircle, Clock, XCircle, ChevronRight, Plus, Minus,
  Home, BarChart2, Pause, PhoneCall, X, RefreshCw,
  Smile, Meh, Frown, Table2, Kanban, Calendar, MapPin, Activity, ClipboardList, Inbox,
} from 'lucide-react';
import CallNotesSection from '@/components/CallNotesSection';
import MetaHealthView from '@/components/MetaHealthView';
import LeadTrackerSection from '@/components/leadTracker/LeadTrackerSection';
import BillingAlerts from '@/components/leadTracker/BillingAlerts';
import ClientQuickLinks from '@/components/ClientQuickLinks';
import { SIDES, SIDE_LABEL, SIDE_PATH, WORDS, type Side } from '@/lib/side';

// Leaflet needs `window`, so the map is client-only — and only downloaded when
// someone actually opens the Map tab.
const ClientAreaMap = dynamic(() => import('@/components/ClientAreaMap'), {
  ssr: false,
  loading: () => <p className="text-sm" style={{ color: 'var(--text-muted)' }}>Loading map…</p>,
});

interface ClientRow {
  id: number;
  name: string;
  start_date: string;
  date_launched: string | null;
  retainer_price: number | null; // null when masked from a non-Jesse admin
  daily_ad_spend: number;
  ad_spend: number;
  client_status: string;
  internal_notes: string | null;
  next_checkin: string | null;
  rebilling_date: string | null;
  contact_name: string | null;
  checkin_count: number;
  testimonial_collected: number;
  cached_leads: number;
  cached_inhome: number;
  total_quotes: number;
  closed_deals: number;
  revenue_closed: number;
  days_as_client: number;
  total_payments_received: number | null; // null when masked from a non-Jesse admin
  latest_sentiment: string | null;
  total_ad_spend: number;
  meta_connected: boolean;
  // Where total_ad_spend came from ('meta' is live; the others are stand-ins)
  // and, if Meta credentials are saved but the call failed, why.
  spend_source?: 'meta' | 'manual' | 'estimate';
  has_meta_credentials?: boolean;
  meta_error?: string | null;
  meta_stale?: boolean; // spend is Meta's last real answer, not a fresh one (a refresh failed)
  meta_fetched_at?: number | null;
  meta_zero?: boolean; // Meta is answering and says $0 has been spent since launch
  ghl_error?: string | null;
  best_ad_cpl: number | null;
  best_ad_name: string | null;
  last_lead_at: string | null;
  contact_pct: number | null;
  appointments: number;
  no_show: number;
  shows: number;
  show_pct: number | null;
  recent_cpl_3d: number | null; // overall CPL over the last 3 days
  recent_cpl_7d: number | null; // overall CPL over the last 7 days
  recent_leads_7d: number | null; // leads created in the last 7 days (null = unknown, not zero)
  live_as_of?: number; // epoch ms the live (GoHighLevel/Meta) figures on this row were computed
  live_age_ms?: number; // how old they were when the server answered (server clock)
  live_refreshing?: boolean; // newer live figures are on their way — ask again shortly
}

// While the server brings out-of-date live figures up to date (it answers at once with
// what it has and refreshes behind the response), look again every few seconds — for up
// to a minute — instead of leaving the old numbers up.
const LIVE_POLL_MS = 4000;
const LIVE_MAX_POLLS = 15;

// GHL Client Success pipeline stage → kanban column mapping
const GHL_STAGE_MAP: Record<string, string> = {
  '37b4984c-ced0-4c4a-ae9e-075c0652ca68': 'Onboarding',
  '9e3dd044-95f9-4d69-8a2c-062c51a7f131': 'Launching',
  '524b1068-7c7e-4027-bf29-19732b1c3550': '14 Day Check-in',
  'fe24f411-4ef3-485f-b459-b466a7732ffd': '28 Day Check-in',
  '975f12bd-28b9-4266-be98-ec6c9d7c6ee0': 'Month 1',
  '4ec09a2f-5207-4c28-afb3-474483044f53': 'Month 1',
};

const GHL_REVERSE_MAP: Record<string, string> = {
  'Onboarding':       '37b4984c-ced0-4c4a-ae9e-075c0652ca68',
  'Launching':        '9e3dd044-95f9-4d69-8a2c-062c51a7f131',
  '14 Day Check-in':  '524b1068-7c7e-4027-bf29-19732b1c3550',
  '28 Day Check-in':  'fe24f411-4ef3-485f-b459-b466a7732ffd',
};

const KANBAN_STAGES = [
  { key: 'Onboarding',      label: 'Onboarding',      color: '#6c63ff', ghl: true,  desc: 'Signed & setting up' },
  { key: 'Launching',       label: 'Launching',       color: '#38bdf8', ghl: true,  desc: 'Ads going live' },
  { key: '14 Day Check-in', label: '14 Day Check-in', color: '#a78bfa', ghl: true,  desc: 'First check-in call' },
  { key: '28 Day Check-in', label: '28 Day Check-in', color: '#f59e0b', ghl: true,  desc: 'Second check-in call' },
  { key: 'Month 1',         label: 'Month 1',         color: '#22c55e', ghl: false, desc: '30–60 days in' },
  { key: 'Month 2',         label: 'Month 2',         color: '#10b981', ghl: false, desc: '60–90 days in' },
  { key: 'Month 3+',        label: 'Month 3+',        color: '#0ea5e9', ghl: false, desc: '90+ days — long term' },
  { key: 'At Risk',         label: 'At Risk',         color: '#ef4444', ghl: false, desc: 'Needs urgent attention' },
  { key: 'Churned',         label: 'Churned',         color: '#64748b', ghl: false, desc: 'No longer active' },
];

const SENTIMENT_CONFIG: Record<string, { icon: React.ReactNode; color: string; label: string }> = {
  happy:   { icon: <Smile size={12} />,  color: '#22c55e', label: 'Happy' },
  neutral: { icon: <Meh size={12} />,    color: '#f59e0b', label: 'Neutral' },
  unhappy: { icon: <Frown size={12} />,  color: '#ef4444', label: 'Unhappy' },
};

function fmt$(n: number) {
  return `$${Math.round(n).toLocaleString()}`;
}
// retainer_price comes back null from the API for any admin who isn't Jesse
function fmtRetainer(v: number | null): string {
  return v == null ? '🔒 Hidden' : `${fmt$(v)}/mo`;
}
function sumRetainer(clients: ClientRow[]): string {
  if (clients.length > 0 && clients.every(c => c.retainer_price == null)) return '🔒 Hidden';
  return fmt$(clients.reduce((s, c) => s + (c.retainer_price ?? 0), 0));
}
// total_payments_received (LTV) is derived from retainer, so it's masked the same way
function fmtLTV(v: number | null): string {
  return v == null ? '🔒 Hidden' : fmt$(v);
}
function sumLTV(clients: ClientRow[]): string {
  if (clients.length > 0 && clients.every(c => c.total_payments_received == null)) return '🔒 Hidden';
  return fmt$(clients.reduce((s, c) => s + (c.total_payments_received ?? 0), 0));
}
function tenure(days: number) {
  if (days < 30) return `${days}d`;
  if (days < 365) return `${Math.floor(days / 30)}mo`;
  const y = Math.floor(days / 365), m = Math.floor((days % 365) / 30);
  return m > 0 ? `${y}y ${m}mo` : `${y}y`;
}
// Tenure display is measured from ads-launch date (falls back to contract
// start date if the client hasn't launched yet) — reflects how long the
// campaign has actually been live, not just how long the contract's existed.
function daysSinceLaunch(c: ClientRow): number {
  const base = c.date_launched || c.start_date;
  return Math.max(0, Math.floor((Date.now() - new Date(base).getTime()) / 86400000));
}
function fmtLastLead(dateStr: string | null): string {
  if (!dateStr) return 'Never';
  const days = Math.floor((Date.now() - new Date(dateStr).getTime()) / 86400000);
  if (days <= 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days < 14) return `${days}d ago`;
  return `${Math.floor(days / 7)}w ago`;
}
function autoStage(c: ClientRow): string {
  if (c.client_status === 'At Risk' || c.client_status === 'Churned') return c.client_status;
  const d = c.days_as_client;
  if (d <= 35) return 'Onboarding';
  if (d <= 50) return 'Launching';
  if (d <= 65) return '14 Day Check-in';
  if (d <= 80) return '28 Day Check-in';
  if (d <= 95) return 'Month 1';
  if (d <= 125) return 'Month 2';
  return 'Month 3+';
}

// ── Client health rating (green/yellow/red) ──────────────────────────────────
// Shared with the CPL/Best Ad CPL/Last Lead column colors below, so the
// individual columns and the composite Status column can never disagree
// about what counts as "good".
const CPL_GREEN_MAX = 50;
const CPL_YELLOW_MAX = 150;
const LAST_LEAD_GREEN_MAX_DAYS = 3;
const LAST_LEAD_YELLOW_MAX_DAYS = 7;
// No precedent elsewhere in this file for a lead-VOLUME threshold — a
// starting point, easy to retune here if it doesn't match reality.
const TOTAL_LEADS_GREEN_MIN = 10;
const TOTAL_LEADS_YELLOW_MIN = 3;

// Same CPL bands the CPL / Best Ad CPL columns use, for the trailing-window
// CPL columns (a missing figure — no Meta spend or no leads — reads muted).
function cplBandColor(v: number | null): string {
  if (v == null) return 'var(--text-muted)';
  return v <= CPL_GREEN_MAX ? 'var(--green)' : v <= CPL_YELLOW_MAX ? 'var(--yellow)' : 'var(--red)';
}

type HealthStatus = 'green' | 'yellow' | 'red';

// Each signal scores 0 (bad) / 1 (mediocre, OR genuinely unknown) / 2 (good) —
// "unknown" scores neutral rather than bad, so a client missing Meta
// credentials isn't penalized the same as one that's actually performing
// poorly. Summed out of 8 and banded into green/yellow/red.
function scoreLastLead(c: ClientRow): number {
  if (c.ghl_error) return 1;
  if (!c.last_lead_at) return 0;
  const days = Math.floor((Date.now() - new Date(c.last_lead_at).getTime()) / 86400000);
  if (days <= LAST_LEAD_GREEN_MAX_DAYS) return 2;
  if (days <= LAST_LEAD_YELLOW_MAX_DAYS) return 1;
  return 0;
}
function scoreCpl(cpl: number): number {
  if (cpl <= 0) return 1; // no spend or no leads yet — not evidence of a problem
  if (cpl <= CPL_GREEN_MAX) return 2;
  if (cpl <= CPL_YELLOW_MAX) return 1;
  return 0;
}
function scoreBestAdCpl(v: number | null): number {
  if (v == null) return 1;
  if (v <= CPL_GREEN_MAX) return 2;
  if (v <= CPL_YELLOW_MAX) return 1;
  return 0;
}
function scoreTotalLeads(n: number): number {
  if (n >= TOTAL_LEADS_GREEN_MIN) return 2;
  if (n >= TOTAL_LEADS_YELLOW_MIN) return 1;
  return 0;
}
function computeHealth(c: ClientRow, cpl: number): { status: HealthStatus; points: number; breakdown: string[] } {
  const points = scoreLastLead(c) + scoreCpl(cpl) + scoreBestAdCpl(c.best_ad_cpl) + scoreTotalLeads(c.cached_leads);
  const status: HealthStatus = points >= 6 ? 'green' : points >= 3 ? 'yellow' : 'red';
  return {
    status, points,
    breakdown: [
      `Last lead — ${c.ghl_error ? 'unknown (GHL not syncing)' : fmtLastLead(c.last_lead_at)}`,
      `CPL — ${cpl > 0 ? fmt$(cpl) : 'no data'}`,
      `Best Ad CPL — ${c.best_ad_cpl != null ? fmt$(c.best_ad_cpl) : 'no data'}`,
      `Total leads — ${c.cached_leads}`,
    ],
  };
}
const HEALTH_CONFIG: Record<HealthStatus, { color: string; label: string }> = {
  green:  { color: 'var(--green)',  label: 'Healthy' },
  yellow: { color: 'var(--yellow)', label: 'Watch' },
  red:    { color: 'var(--red)',    label: 'At Risk' },
};

// ── Meta sync status ──────────────────────────────────────────────────────────
// Ad spend used to render identically whether it was live from Meta, a manual
// entry, or a daily-budget estimate — only a tiny green dot marked the live
// ones, and a failing Meta connection just quietly dropped to an estimate. This
// makes the source explicit and puts the real failure reason on hover.
function SpendIndicator({ c }: { c: ClientRow }) {
  // Meta refused the latest refresh but the figure is still Meta's own last answer.
  if (c.meta_stale && c.meta_error) {
    return (
      <span className="ml-1.5 inline-flex items-center gap-0.5 text-xs font-medium" style={{ color: 'var(--yellow)' }}
        title={`${c.meta_error}\n\nThis is Meta's last real figure, not a fresh one.`}>
        <AlertTriangle size={11} /> stale
      </span>
    );
  }
  if (c.meta_error) {
    return (
      <span className="ml-1.5 inline-flex items-center gap-0.5 text-xs font-medium" style={{ color: 'var(--red)' }}
        title={`Meta is NOT syncing for this client — ${c.meta_error}\n\nThe spend shown is a ${c.spend_source === 'manual' ? 'manual entry' : 'daily-budget estimate'}, not live data.`}>
        <AlertTriangle size={11} /> not syncing
      </span>
    );
  }
  // Meta is connected and answering, and says nothing was spent since launch — so
  // the figure shown is the manual/estimated one, not Meta's.
  if (c.meta_zero) {
    return (
      <span className="ml-1.5 inline-flex items-center gap-0.5 text-xs font-medium" style={{ color: 'var(--yellow)' }}
        title={`Meta is connected and reports $0 spent since this client launched. The ads may be paused, there may be a billing problem, or this may be the wrong ad account. The figure shown is a ${c.spend_source === 'manual' ? 'manual entry' : 'daily-budget estimate'}, not Meta's.`}>
        <AlertTriangle size={11} /> Meta: $0
      </span>
    );
  }
  if (c.spend_source === 'meta') {
    return <span className="ml-1 text-xs" style={{ color: 'var(--green)' }} title="Live from Meta">●</span>;
  }
  if (c.spend_source === 'manual') {
    return <span className="ml-1.5 text-xs font-normal" style={{ color: 'var(--text-muted)' }} title="A manually entered total — not synced from Meta">manual</span>;
  }
  if (c.spend_source === 'estimate') {
    return <span className="ml-1.5 text-xs font-normal" style={{ color: 'var(--text-muted)' }} title="Estimated from daily budget × days as a client — not synced from Meta">est.</span>;
  }
  return null;
}

// A GHL reason ending like this means no pipeline was ever connected (see
// lib/ghl.ts's describeMissingGhlConfig) — there's no earlier real sync to
// call "last saved", so that trailing sentence doesn't fit these.
const GHL_NEVER_CONFIGURED = /leads (have never been pulled|can't be pulled without one)\.$/;

// "…showing the last saved count" is only true once a real sync has run and then
// failed — a client with no pipeline connected at all has no earlier count to
// fall back to, so its own reason is used as-is instead of that preamble.
function ghlTooltip(reason: string, context: 'leads' | 'lastLead'): string {
  if (GHL_NEVER_CONFIGURED.test(reason)) return reason;
  return context === 'lastLead'
    ? `Unknown — GoHighLevel isn't syncing for this client. ${reason}`
    : `GoHighLevel isn't syncing for this client — showing the last saved count, which may be out of date. ${reason}`;
}

// Groups clients by failure reason so 9 expired tokens read as one line, not nine.
function SyncIssuesBanner({ clients, loadError, ghlError }: { clients: ClientRow[]; loadError: string | null; ghlError: string | null }) {
  const byReason = new Map<string, { names: string[]; stale: boolean }>();
  const ghlByReason = new Map<string, string[]>();
  const zeroSpend: string[] = [];
  for (const c of clients) {
    if (c.client_status === 'Churned') continue;
    if (c.meta_error) {
      // "…Showing the last figure Meta returned, from 3 minutes ago." differs per client and would
      // split one shared reason into several lines — group on the reason alone.
      const reason = c.meta_error.replace(/ Showing (the last figure Meta returned, from|per-ad figures from) .*$/, '');
      const prev = byReason.get(reason);
      byReason.set(reason, { names: [...(prev?.names ?? []), c.name], stale: (prev?.stale ?? true) && !!c.meta_stale });
    }
    if (c.ghl_error) ghlByReason.set(c.ghl_error, [...(ghlByReason.get(c.ghl_error) ?? []), c.name]);
    if (c.meta_zero && !c.meta_error) zeroSpend.push(c.name);
  }
  if (!loadError && !ghlError && byReason.size === 0 && ghlByReason.size === 0 && zeroSpend.length === 0) return null;

  return (
    <div className="card p-4 mb-5 flex items-start gap-3" style={{ borderColor: 'var(--red)' }}>
      <AlertTriangle size={16} className="shrink-0 mt-0.5" style={{ color: 'var(--red)' }} />
      <div className="min-w-0 space-y-2">
        <p className="text-sm font-semibold" style={{ color: 'var(--red)' }}>Some client data isn't syncing</p>
        <ul className="text-xs space-y-1.5" style={{ color: 'var(--text-muted)' }}>
          {loadError && <li><strong style={{ color: 'var(--text)' }}>Client list:</strong> {loadError}</li>}
          {ghlError && <li><strong style={{ color: 'var(--text)' }}>GoHighLevel:</strong> {ghlError} Journey stages fall back to time-based guesses until it's fixed.</li>}
          {[...byReason.entries()].map(([reason, { names, stale }]) => (
            <li key={`meta-${reason}`}>
              <strong style={{ color: 'var(--text)' }}>Meta — {names.length} client{names.length === 1 ? '' : 's'}</strong> ({names.join(', ')}): {reason}
              {stale && ' Their figures are the last ones Meta returned, so they may be a little behind.'}
            </li>
          ))}
          {zeroSpend.length > 0 && (
            <li>
              <strong style={{ color: 'var(--text)' }}>Meta reports $0 spent — {zeroSpend.length} client{zeroSpend.length === 1 ? '' : 's'}</strong> ({zeroSpend.join(', ')}):
              the ads may be paused, there may be a billing problem, or it may be the wrong ad account. The spend shown for them is an estimate, not Meta's.
            </li>
          )}
          {[...ghlByReason.entries()].map(([reason, names]) => (
            <li key={`ghl-${reason}`}>
              <strong style={{ color: 'var(--text)' }}>GoHighLevel leads — {names.length} client{names.length === 1 ? '' : 's'}</strong> ({names.join(', ')}): {reason}{' '}
              {GHL_NEVER_CONFIGURED.test(reason) ? 'Their Leads count is stuck at 0, not stale — nothing has ever been pulled.' : 'Lead counts shown are the last saved numbers, and Last Lead is unknown.'}
            </li>
          ))}
        </ul>
        <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
          Until fixed, affected ad spend is a manual entry, an estimate or Meta's last known figure — not live data. The <strong style={{ color: 'var(--text)' }}>Meta Health</strong> tab shows exactly what's wrong with each connection and how to fix it; GoHighLevel keys are in{' '}
          <Link href="/admin" className="underline" style={{ color: 'var(--accent)' }}>Admin Settings</Link>.
        </p>
      </div>
    </div>
  );
}

// ── Kanban Card ───────────────────────────────────────────────────────────────
function KanbanCard({ c, onUpdate, ghlStage, onClick, side }: {
  c: ClientRow; onUpdate: (id: number, patch: Partial<ClientRow>) => void;
  ghlStage?: string; onClick: () => void; side: Side;
}) {
  const totalAdSpend = c.total_ad_spend ?? (c.ad_spend || (c.daily_ad_spend * c.days_as_client));
  const cpl = c.cached_leads > 0 ? totalAdSpend / c.cached_leads : 0;
  const sentiment = c.latest_sentiment ? SENTIMENT_CONFIG[c.latest_sentiment] : null;
  const daysUntilBilling = c.rebilling_date
    ? Math.ceil((new Date(c.rebilling_date).getTime() - Date.now()) / 86400000) : null;

  async function patch(update: Partial<ClientRow>) {
    onUpdate(c.id, update);
    await fetch('/api/admin/overview', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: c.id, ...update }) });
  }

  return (
    <div className="card p-3.5 space-y-2.5 text-sm cursor-pointer hover:border-[var(--accent)] transition-colors" onClick={onClick}>
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <div className="w-7 h-7 rounded flex items-center justify-center text-white font-bold text-xs shrink-0" style={{ background: 'var(--accent)' }}>
            {c.name.charAt(0)}
          </div>
          <div className="min-w-0">
            <p className="font-semibold text-sm truncate">{c.name}</p>
            {c.contact_name && <p className="text-xs truncate" style={{ color: 'var(--text-muted)' }}>{c.contact_name}</p>}
          </div>
        </div>
        {sentiment && (
          <span className="flex items-center gap-1 text-xs shrink-0 px-1.5 py-0.5 rounded-full" style={{ background: `${sentiment.color}18`, color: sentiment.color }}>
            {sentiment.icon} {sentiment.label}
          </span>
        )}
      </div>

      <div className="flex flex-wrap gap-1.5">
        <span className="text-xs px-2 py-0.5 rounded-full" style={{ background: 'var(--surface-2)', color: 'var(--text-muted)', border: '1px solid var(--border)' }}>
          {tenure(daysSinceLaunch(c))}
        </span>
        {ghlStage && (
          <span className="text-xs px-2 py-0.5 rounded-full" style={{ background: 'rgba(13,155,110,0.12)', color: 'var(--accent)' }}>
            GHL ✓
          </span>
        )}
        {daysUntilBilling !== null && daysUntilBilling <= 7 && (
          <span className="text-xs px-2 py-0.5 rounded-full" style={{ background: 'rgba(245,158,11,0.12)', color: '#f59e0b' }}>
            Bill {daysUntilBilling}d
          </span>
        )}
      </div>

      <div className="grid grid-cols-2 gap-1.5 text-xs">
        <div className="rounded p-2" style={{ background: 'var(--surface-2)', border: '1px solid var(--border)' }}>
          <p style={{ color: 'var(--text-muted)' }}>Retainer</p>
          <p className="font-bold" style={{ color: 'var(--accent)' }}>{fmtRetainer(c.retainer_price)}</p>
        </div>
        <div className="rounded p-2" style={{ background: 'var(--surface-2)', border: '1px solid var(--border)' }}>
          <p className="flex items-center gap-1" style={{ color: 'var(--text-muted)' }}>
            CPL
            {c.meta_error && (
              <span title={`Meta is NOT syncing for this client — ${c.meta_error}\n\nThis CPL uses a ${c.spend_source === 'manual' ? 'manual' : 'estimated'} spend figure, not live data.`}>
                <AlertTriangle size={10} style={{ color: 'var(--red)' }} />
              </span>
            )}
          </p>
          <p className="font-bold" style={{ color: cpl > 0 && cpl <= 50 ? 'var(--green)' : cpl > 150 ? 'var(--red)' : cpl > 0 ? 'var(--yellow)' : 'var(--text-muted)' }}>
            {cpl > 0 ? `$${Math.round(cpl)}` : '—'}
          </p>
        </div>
      </div>

      <div className="flex items-center justify-between text-xs" style={{ color: 'var(--text-muted)' }}>
        <span className="flex items-center gap-1">
          {c.cached_leads > 0 ? `${c.cached_leads} leads` : '— leads'}
          {c.ghl_error && (
            <span title={ghlTooltip(c.ghl_error, 'leads')}>
              <AlertTriangle size={10} style={{ color: 'var(--red)' }} />
            </span>
          )}
        </span>
        <span>·</span>
        {/* AV counts jobs closed from quotes; a facility has no quotes — it counts completed tours */}
        <span>{side === 'alf' ? `${c.shows} tour${c.shows === 1 ? '' : 's'}` : `${c.closed_deals} closed`}</span>
        <span>·</span>
        <div className="flex items-center gap-1">
          <PhoneCall size={9} />
          <span>{c.checkin_count}</span>
          <button onClick={e => { e.stopPropagation(); patch({ checkin_count: Math.max(0, c.checkin_count - 1) }); }}
            className="w-4 h-4 rounded flex items-center justify-center" style={{ background: 'var(--border)' }} >
            <Minus size={7} />
          </button>
          <button onClick={e => { e.stopPropagation(); patch({ checkin_count: c.checkin_count + 1 }); }}
            className="w-4 h-4 rounded flex items-center justify-center" style={{ background: 'var(--accent)', color: '#fff' }}>
            <Plus size={7} />
          </button>
        </div>
      </div>
    </div>
  );
}

// ── Overview Table ────────────────────────────────────────────────────────────
function OverviewTable({ clients, onSelect, side }: { clients: ClientRow[]; onSelect: (c: ClientRow) => void; side: Side }) {
  const words = WORDS[side];
  const active = clients.filter(c => c.client_status !== 'Churned');
  const notReporting7d = active.filter(c => c.recent_leads_7d == null).length;
  // Churned clients sink to the bottom — still listed, just out of the way.
  // Array.sort is stable, so everyone else keeps the order the API gave them.
  const ordered = [...clients].sort((a, b) => Number(a.client_status === 'Churned') - Number(b.client_status === 'Churned'));

  return (
    <div className="space-y-4">
      {/* Summary bar */}
      <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-7 gap-3">
        {[
          { label: 'Active Clients',   value: String(active.length),                                          color: 'var(--accent)' },
          { label: 'MRR',              value: sumRetainer(active), color: 'var(--green)' },
          {
            label: 'Total Ad Spend', value: fmt$(active.reduce((s, c) => s + (c.total_ad_spend || 0), 0)), color: 'var(--yellow)',
            // The total silently mixes live Meta figures with manual entries and
            // estimates — say how much of it is actually live.
            sub: active.some(c => c.spend_source) ? `${active.filter(c => c.spend_source === 'meta').length} of ${active.length} live from Meta` : undefined,
            subWarn: active.some(c => c.meta_error),
          },
          { label: 'Total Leads',      value: String(active.reduce((s, c) => s + c.cached_leads, 0)),        color: 'var(--yellow)' },
          {
            label: 'Total Leads (Last 7 Days)', value: String(active.reduce((s, c) => s + (c.recent_leads_7d ?? 0), 0)), color: 'var(--accent)',
            // A client GoHighLevel isn't answering for is left out of the total, not counted as 0.
            sub: notReporting7d > 0 ? `${notReporting7d} client${notReporting7d === 1 ? '' : 's'} not reporting` : undefined,
            subWarn: true,
          },
          side === 'alf'
            ? { label: words.shows, value: String(active.reduce((s, c) => s + c.shows, 0)), color: 'var(--green)' }
            : { label: 'Jobs Closed',      value: String(active.reduce((s, c) => s + c.closed_deals, 0)),        color: 'var(--green)' },
          { label: 'At Risk',          value: String(clients.filter(c => c.client_status === 'At Risk').length), color: '#f59e0b' },
        ].map(s => (
          <div key={s.label} className="card px-4 py-3 flex items-center justify-between gap-2">
            <div className="min-w-0">
              <span className="text-xs block" style={{ color: 'var(--text-muted)' }}>{s.label}</span>
              {s.sub && <span className="text-[10px] block mt-0.5" style={{ color: s.subWarn ? 'var(--red)' : 'var(--text-muted)' }}>{s.sub}</span>}
            </div>
            <span className="font-bold text-lg" style={{ color: s.color }}>{s.value}</span>
          </div>
        ))}
      </div>

      {/* Table */}
      <div className="card overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-sm" style={{ minWidth: 900 }}>
            <thead>
              <tr style={{ background: 'var(--surface-2)', borderBottom: '1px solid var(--border)' }}>
                {['Client', 'Status', 'Stage', 'Tenure', 'Retainer', 'Ad Spend', 'CPL', 'CPL (3d)', 'CPL (7d)', 'Best Ad', 'Last Lead', 'Leads', 'Leads (7d)', 'Contact %', words.appointments, words.shows, words.costPer,
                  // AV closes jobs from quotes; a facility has no quotes, so its two columns are left out
                  ...(side === 'alf' ? [] : ['Jobs Closed', 'Close %']),
                  'Check-ins', 'Sentiment', 'Next Billing'].map(h => (
                  <th key={h} className="text-left px-4 py-3 text-xs font-semibold uppercase tracking-wide whitespace-nowrap" style={{ color: 'var(--text-muted)' }}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {ordered.map((c, i) => {
                const totalAdSpend = c.total_ad_spend ?? (c.ad_spend || (c.daily_ad_spend * c.days_as_client));
                const cpl = c.cached_leads > 0 ? totalAdSpend / c.cached_leads : 0;
                // AV: ad spend per booked appointment. ALF: per COMPLETED tour — that is what a facility is promised.
                const cpAppt = side === 'alf'
                  ? (c.shows > 0 ? totalAdSpend / c.shows : 0)
                  : (c.appointments > 0 ? totalAdSpend / c.appointments : 0);
                const closeRate = c.total_quotes > 0 ? (c.closed_deals / c.total_quotes) * 100 : 0;
                const health = computeHealth(c, cpl);
                const sentiment = c.latest_sentiment ? SENTIMENT_CONFIG[c.latest_sentiment] : null;
                const stage = KANBAN_STAGES.find(s => s.key === c.client_status) ?? KANBAN_STAGES.find(s => s.key === autoStage(c));
                const daysUntilBilling = c.rebilling_date
                  ? Math.ceil((new Date(c.rebilling_date).getTime() - Date.now()) / 86400000) : null;

                return (
                  <tr key={c.id}
                    className="hover:bg-[var(--surface-2)] cursor-pointer transition-colors"
                    style={{ borderBottom: i < ordered.length - 1 ? '1px solid var(--border)' : 'none' }}
                    onClick={() => onSelect(c)}>
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-2">
                        <div className="w-7 h-7 rounded flex items-center justify-center text-white font-bold text-xs shrink-0" style={{ background: 'var(--accent)' }}>
                          {c.name.charAt(0)}
                        </div>
                        <div>
                          <p className="font-medium">{c.name}</p>
                          {c.contact_name && <p className="text-xs" style={{ color: 'var(--text-muted)' }}>{c.contact_name}</p>}
                        </div>
                      </div>
                    </td>
                    <td className="px-4 py-3">
                      <span
                        className="inline-flex w-3 h-3 rounded-full"
                        style={{ background: HEALTH_CONFIG[health.status].color }}
                        title={`${HEALTH_CONFIG[health.status].label} (${health.points}/8)\n\n${health.breakdown.join('\n')}`}
                      />
                    </td>
                    <td className="px-4 py-3">
                      <span className="text-xs px-2 py-0.5 rounded-full font-medium" style={{ background: `${stage?.color ?? '#888'}18`, color: stage?.color ?? '#888' }}>
                        {c.client_status || autoStage(c)}
                      </span>
                    </td>
                    <td className="px-4 py-3 font-medium" style={{ color: 'var(--text-muted)' }}>{tenure(daysSinceLaunch(c))}</td>
                    <td className="px-4 py-3 font-semibold" style={{ color: 'var(--accent)' }}>{fmtRetainer(c.retainer_price)}</td>
                    <td className="px-4 py-3 font-semibold" style={{ color: 'var(--yellow)' }}>
                      {totalAdSpend > 0 ? fmt$(totalAdSpend) : '—'}
                      <SpendIndicator c={c} />
                    </td>
                    <td className="px-4 py-3 font-semibold" style={{ color: cpl > 0 && cpl <= 50 ? 'var(--green)' : cpl > 150 ? 'var(--red)' : cpl > 0 ? 'var(--yellow)' : 'var(--text-muted)' }}>
                      {cpl > 0 ? `$${Math.round(cpl)}` : '—'}
                    </td>
                    <td className="px-4 py-3 font-semibold" style={{ color: cplBandColor(c.recent_cpl_3d) }}
                      title="Overall cost per lead, last 3 days">
                      {c.recent_cpl_3d != null ? `$${Math.round(c.recent_cpl_3d)}` : '—'}
                    </td>
                    <td className="px-4 py-3 font-semibold" style={{ color: cplBandColor(c.recent_cpl_7d) }}
                      title="Overall cost per lead, last 7 days">
                      {c.recent_cpl_7d != null ? `$${Math.round(c.recent_cpl_7d)}` : '—'}
                    </td>
                    <td className="px-4 py-3">
                      <p className="font-semibold truncate max-w-[160px]" style={{ color: c.best_ad_cpl == null ? 'var(--text-muted)' : c.best_ad_cpl <= CPL_GREEN_MAX ? 'var(--green)' : c.best_ad_cpl <= CPL_YELLOW_MAX ? 'var(--yellow)' : 'var(--red)' }}
                        title={c.best_ad_name ?? undefined}>
                        {c.best_ad_name ?? '—'}
                      </p>
                      {c.best_ad_cpl != null && <p className="text-xs" style={{ color: 'var(--text-muted)' }}>${Math.round(c.best_ad_cpl)} CPL</p>}
                    </td>
                    <td className="px-4 py-3 whitespace-nowrap" style={{
                      color: c.ghl_error ? 'var(--text-muted)'
                        : !c.last_lead_at ? 'var(--red)'
                        : Math.floor((Date.now() - new Date(c.last_lead_at).getTime()) / 86400000) <= 3 ? 'var(--green)'
                        : Math.floor((Date.now() - new Date(c.last_lead_at).getTime()) / 86400000) <= 7 ? 'var(--yellow)'
                        : 'var(--red)',
                    }}>
                      {c.ghl_error ? <span title={ghlTooltip(c.ghl_error, 'lastLead')}>Unknown</span> : fmtLastLead(c.last_lead_at)}
                    </td>
                    <td className="px-4 py-3 text-center">
                      {c.cached_leads > 0 ? c.cached_leads : '—'}
                      {c.ghl_error && (
                        <span title={ghlTooltip(c.ghl_error, 'leads')}>
                          <AlertTriangle size={11} className="inline ml-1" style={{ color: 'var(--red)' }} />
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-center font-bold" style={{ color: c.recent_leads_7d == null ? 'var(--text-muted)' : 'var(--text)' }}
                      title={c.recent_leads_7d == null ? 'Unknown — GoHighLevel is not answering for this client' : 'Leads created in the last 7 days (the count the 7-day CPL divides by)'}>
                      {c.recent_leads_7d != null ? c.recent_leads_7d : '—'}
                    </td>
                    <td className="px-4 py-3 text-center font-semibold" style={{ color: c.contact_pct == null ? 'var(--text-muted)' : c.contact_pct >= 60 ? 'var(--green)' : c.contact_pct >= 30 ? 'var(--yellow)' : 'var(--red)' }}>
                      {c.contact_pct != null ? `${Math.round(c.contact_pct)}%` : '—'}
                    </td>
                    <td className="px-4 py-3 text-center">{c.appointments > 0 ? c.appointments : '—'}</td>
                    <td className="px-4 py-3 text-center">
                      {side === 'alf' ? (
                        // A tour is completed unless its lead sits in a No-Show or Rescheduled stage — so there
                        // is always a number to show once a tour is booked, and nothing to be "n/a" about.
                        c.appointments > 0 ? (
                          <span title={words.showsHint}>
                            <span className="font-semibold" style={{ color: c.show_pct == null ? 'var(--text-muted)' : c.show_pct >= 80 ? 'var(--green)' : c.show_pct >= 50 ? 'var(--yellow)' : 'var(--red)' }}>
                              {c.shows}/{c.appointments}
                            </span>
                            {c.show_pct != null && (
                              <span className="text-xs ml-1" style={{ color: 'var(--text-muted)' }}>({Math.round(c.show_pct)}%)</span>
                            )}
                          </span>
                        ) : '—'
                      ) : c.appointments > 0 ? (
                        c.no_show === 0 ? (
                          // Shows are "booked minus whoever sits in a No-Show stage". With nobody in one,
                          // that is every appointment — which says nothing about whether they happened.
                          <span className="text-xs" style={{ color: 'var(--text-muted)' }}
                            title="No results are being recorded for this client's appointments (nobody is in a No-Show stage), so whether they showed isn't known. This used to read every booked appointment as a show.">
                            n/a
                          </span>
                        ) : (
                          <span title="Every booked appointment counts as a show unless the lead sits in a No-Show stage.">
                            <span className="font-semibold" style={{ color: c.show_pct == null ? 'var(--text-muted)' : c.show_pct >= 80 ? 'var(--green)' : c.show_pct >= 50 ? 'var(--yellow)' : 'var(--red)' }}>
                              {c.shows}/{c.appointments}
                            </span>
                            {c.show_pct != null && (
                              <span className="text-xs ml-1" style={{ color: 'var(--text-muted)' }}>({Math.round(c.show_pct)}%)</span>
                            )}
                          </span>
                        )
                      ) : '—'}
                    </td>
                    <td className="px-4 py-3 text-center font-semibold" title={words.costPerHint}
                      // The green/red bands are AV's in-home-estimate costs; a facility's tours have none yet.
                      style={{ color: side === 'alf' ? (cpAppt > 0 ? 'var(--text)' : 'var(--text-muted)') : cpAppt > 0 && cpAppt <= 150 ? 'var(--green)' : cpAppt > 400 ? 'var(--red)' : cpAppt > 0 ? 'var(--yellow)' : 'var(--text-muted)' }}>
                      {cpAppt > 0 ? `$${Math.round(cpAppt)}` : '—'}
                    </td>
                    {side === 'av' && (
                      <>
                        <td className="px-4 py-3 text-center font-semibold" style={{ color: 'var(--green)' }}>{c.closed_deals}</td>
                        <td className="px-4 py-3 text-center" style={{ color: closeRate >= 30 ? 'var(--green)' : closeRate > 0 ? 'var(--yellow)' : 'var(--text-muted)' }}>
                          {c.total_quotes > 0 ? `${closeRate.toFixed(0)}%` : '—'}
                        </td>
                      </>
                    )}
                    <td className="px-4 py-3 text-center">
                      <span className="inline-flex items-center gap-1" style={{ color: 'var(--text-muted)' }}>
                        <PhoneCall size={11} /> {c.checkin_count}
                      </span>
                    </td>
                    <td className="px-4 py-3">
                      {sentiment ? (
                        <span className="inline-flex items-center gap-1 text-xs px-2 py-0.5 rounded-full" style={{ background: `${sentiment.color}18`, color: sentiment.color }}>
                          {sentiment.icon} {sentiment.label}
                        </span>
                      ) : <span style={{ color: 'var(--text-muted)' }}>—</span>}
                    </td>
                    <td className="px-4 py-3 text-sm whitespace-nowrap" style={{ color: daysUntilBilling !== null && daysUntilBilling <= 7 ? '#f59e0b' : 'var(--text-muted)' }}>
                      {c.rebilling_date ? new Date(c.rebilling_date).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : '—'}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

// ── Month Cohort View ─────────────────────────────────────────────────────────
function MonthView({ clients, onSelect, side }: { clients: ClientRow[]; onSelect: (c: ClientRow) => void; side: Side }) {
  function monthLabel(days: number) {
    if (days <= 35) return 'Month 1';
    return `Month ${Math.floor(days / 30)}`;
  }

  const groups = clients.filter(c => c.client_status !== 'Churned').reduce((acc, c) => {
    const label = monthLabel(c.days_as_client);
    if (!acc[label]) acc[label] = [];
    acc[label].push(c);
    return acc;
  }, {} as Record<string, ClientRow[]>);

  const sortedMonths = Object.keys(groups).sort((a, b) => parseInt(a.split(' ')[1]) - parseInt(b.split(' ')[1]));
  const [active, setActive] = useState('');
  useEffect(() => { if (sortedMonths.length && !active) setActive(sortedMonths[0]); }, [sortedMonths.join(',')]);

  const current = groups[active] ?? [];
  const churned = clients.filter(c => c.client_status === 'Churned');

  return (
    <div className="space-y-4">
      {/* Month tabs */}
      <div className="flex gap-2 overflow-x-auto pb-1">
        {sortedMonths.map(m => (
          <button key={m} onClick={() => setActive(m)}
            className="shrink-0 px-4 py-2 rounded-lg text-sm font-medium transition-all flex items-center gap-2"
            style={{ background: active === m ? 'var(--accent)' : 'var(--surface)', color: active === m ? '#fff' : 'var(--text-muted)', border: `1px solid ${active === m ? 'var(--accent)' : 'var(--border)'}` }}>
            {m}
            <span className="text-xs px-1.5 py-0.5 rounded-full" style={{ background: active === m ? 'rgba(255,255,255,0.2)' : 'var(--surface-2)', color: active === m ? '#fff' : 'var(--text-muted)' }}>
              {groups[m].length}
            </span>
          </button>
        ))}
        <button onClick={() => setActive('Churned')}
          className="shrink-0 px-4 py-2 rounded-lg text-sm font-medium transition-all flex items-center gap-2"
          style={{ background: active === 'Churned' ? '#64748b' : 'var(--surface)', color: active === 'Churned' ? '#fff' : 'var(--text-muted)', border: `1px solid ${active === 'Churned' ? '#64748b' : 'var(--border)'}` }}>
          Churned <span className="text-xs px-1.5 py-0.5 rounded-full" style={{ background: active === 'Churned' ? 'rgba(255,255,255,0.2)' : 'var(--surface-2)' }}>{churned.length}</span>
        </button>
      </div>

      {/* Header */}
      {active !== 'Churned' && current.length > 0 && (
        <div className="flex items-center justify-between">
          <div>
            <h2 className="font-semibold text-lg">{active}</h2>
            <p className="text-sm" style={{ color: 'var(--text-muted)' }}>
              {active === 'Month 1' ? 'First month — 2 check-in calls tracked in GHL' : `${current.length} client${current.length !== 1 ? 's' : ''}`}
            </p>
          </div>
          <p className="font-bold text-lg" style={{ color: 'var(--green)' }}>
            {sumRetainer(current)}/mo
          </p>
        </div>
      )}

      {/* Grid */}
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
        {(active === 'Churned' ? churned : current).map(c => (
          <div key={c.id} onClick={() => onSelect(c)} className="cursor-pointer">
            <KanbanCard c={c} onUpdate={() => {}} ghlStage={undefined} onClick={() => onSelect(c)} side={side} />
          </div>
        ))}
        {(active === 'Churned' ? churned : current).length === 0 && (
          <div className="col-span-full text-center py-12 text-sm" style={{ color: 'var(--text-muted)' }}>No clients in {active}</div>
        )}
      </div>
    </div>
  );
}

// ── Internal View ─────────────────────────────────────────────────────────────
function InternalView({ clients }: { clients: ClientRow[] }) {
  const active = clients.filter(c => c.client_status !== 'Churned');
  const churned = clients.filter(c => c.client_status === 'Churned');
  const churnRate = clients.length > 0 ? (churned.length / clients.length) * 100 : 0;
  const testimonials = clients.filter(c => c.testimonial_collected).length;

  return (
    <div className="space-y-4">
      {/* Summary */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        {[
          { label: 'MRR',              value: sumRetainer(active),                  sub: `${active.length} active clients`,    color: 'var(--green)' },
          { label: 'Total LTV',        value: sumLTV(clients),                      sub: 'All-time payments received',         color: 'var(--accent)' },
          { label: 'Churn Rate',       value: `${churnRate.toFixed(1)}%`,           sub: `${churned.length} churned`,          color: churnRate > 20 ? 'var(--red)' : churnRate > 10 ? 'var(--yellow)' : 'var(--green)' },
          { label: 'Testimonials',     value: `${testimonials}/${clients.length}`,  sub: 'Collected',                          color: 'var(--accent)' },
        ].map(s => (
          <div key={s.label} className="card px-4 py-4">
            <p className="text-xs mb-1" style={{ color: 'var(--text-muted)' }}>{s.label}</p>
            <p className="font-bold text-2xl" style={{ color: s.color }}>{s.value}</p>
            <p className="text-xs mt-1" style={{ color: 'var(--text-muted)' }}>{s.sub}</p>
          </div>
        ))}
      </div>

      {/* Per-client MRR & LTV table */}
      <div className="card overflow-hidden">
        <div className="px-4 py-3 border-b" style={{ borderColor: 'var(--border)', background: 'var(--surface-2)' }}>
          <p className="font-semibold text-sm">Client Financial Breakdown</p>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr style={{ background: 'var(--surface-2)', borderBottom: '1px solid var(--border)' }}>
                {['Client', 'Status', 'MRR', 'Tenure', 'LTV', 'Revenue Closed', 'Testimonial'].map(h => (
                  <th key={h} className="text-left px-4 py-3 text-xs font-semibold uppercase tracking-wide whitespace-nowrap" style={{ color: 'var(--text-muted)' }}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {clients.map((c, i) => {
                const isChurned = c.client_status === 'Churned';
                return (
                  <tr key={c.id}
                    className="hover:bg-[var(--surface-2)] transition-colors"
                    style={{ borderBottom: i < clients.length - 1 ? '1px solid var(--border)' : 'none', opacity: isChurned ? 0.5 : 1 }}>
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-2">
                        <div className="w-7 h-7 rounded flex items-center justify-center text-white font-bold text-xs shrink-0" style={{ background: isChurned ? '#64748b' : 'var(--accent)' }}>
                          {c.name.charAt(0)}
                        </div>
                        <div>
                          <p className="font-medium">{c.name}</p>
                          {c.contact_name && <p className="text-xs" style={{ color: 'var(--text-muted)' }}>{c.contact_name}</p>}
                        </div>
                      </div>
                    </td>
                    <td className="px-4 py-3">
                      <span className="text-xs px-2 py-0.5 rounded-full font-medium"
                        style={{ background: isChurned ? 'rgba(100,116,139,0.15)' : 'rgba(34,197,94,0.15)', color: isChurned ? '#64748b' : '#22c55e' }}>
                        {isChurned ? 'Churned' : 'Active'}
                      </span>
                    </td>
                    <td className="px-4 py-3 font-semibold" style={{ color: isChurned ? 'var(--text-muted)' : 'var(--green)' }}>
                      {isChurned ? '—' : fmtRetainer(c.retainer_price)}
                    </td>
                    <td className="px-4 py-3" style={{ color: 'var(--text-muted)' }}>{tenure(daysSinceLaunch(c))}</td>
                    <td className="px-4 py-3 font-semibold" style={{ color: 'var(--accent)' }}>{fmtLTV(c.total_payments_received)}</td>
                    <td className="px-4 py-3 font-semibold" style={{ color: 'var(--green)' }}>
                      {c.revenue_closed > 0 ? fmt$(c.revenue_closed) : '—'}
                    </td>
                    <td className="px-4 py-3">
                      {c.testimonial_collected ? (
                        <span className="text-xs px-2 py-0.5 rounded-full font-medium" style={{ background: 'rgba(34,197,94,0.15)', color: '#22c55e' }}>✓ Collected</span>
                      ) : (
                        <span className="text-xs" style={{ color: 'var(--text-muted)' }}>Not yet</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Churned detail */}
      {churned.length > 0 && (
        <div className="card overflow-hidden">
          <div className="px-4 py-3 border-b" style={{ borderColor: 'var(--border)', background: 'var(--surface-2)' }}>
            <p className="font-semibold text-sm" style={{ color: '#ef4444' }}>Churned Clients ({churned.length})</p>
          </div>
          <div className="divide-y" style={{ borderColor: 'var(--border)' }}>
            {churned.map(c => (
              <div key={c.id} className="px-4 py-3 flex items-center justify-between">
                <div>
                  <p className="font-medium">{c.name}</p>
                  <p className="text-xs" style={{ color: 'var(--text-muted)' }}>Was paying {fmtRetainer(c.retainer_price)} · {tenure(daysSinceLaunch(c))} tenure</p>
                </div>
                <div className="text-right">
                  <p className="font-semibold" style={{ color: 'var(--accent)' }}>{fmtLTV(c.total_payments_received)} LTV</p>
                  {c.testimonial_collected && <p className="text-xs" style={{ color: '#22c55e' }}>Testimonial ✓</p>}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

// ── Media Buyer summary (owner view of the Activity Log) ─────────────────────
interface SummaryRow { clientId: number; clientName: string; adAccountLink: string | null; health: 'healthy' | 'needs_attention' | 'action_required' | null; lastReview: string | null; lastAction: string | null; }
const HEALTH_DISPLAY: Record<string, { emoji: string; label: string; color: string }> = {
  healthy: { emoji: '🟢', label: 'Healthy', color: 'var(--green)' },
  needs_attention: { emoji: '🟡', label: 'Needs Attention', color: 'var(--yellow)' },
  action_required: { emoji: '🔴', label: 'Action Required', color: 'var(--red)' },
};

function MediaBuyerSummary({ side }: { side: Side }) {
  const [rows, setRows] = useState<SummaryRow[]>([]);
  const [counts, setCounts] = useState({ healthy: 0, needsAttention: 0, actionRequired: 0, notReviewed: 0 });
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    fetch(`/api/admin/activity-log/management-summary?side=${side}`).then(r => r.json()).then(data => {
      setRows(data.rows); setCounts(data.counts); setLoading(false);
    });
  }, [side]);

  if (loading) return <p className="text-sm" style={{ color: 'var(--text-muted)' }}>Loading…</p>;

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <p className="text-sm" style={{ color: 'var(--text-muted)' }}>Latest campaign health from the media buyer's Activity Log</p>
        <Link href="/admin/activity-log" className="btn-ghost text-sm flex items-center gap-1.5">
          <ClipboardList size={13} /> Open Activity Log
        </Link>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        {[
          { label: 'Healthy Accounts', value: counts.healthy, color: 'var(--green)' },
          { label: 'Needs Attention', value: counts.needsAttention, color: 'var(--yellow)' },
          { label: 'Action Required', value: counts.actionRequired, color: 'var(--red)' },
          { label: 'Not Reviewed', value: counts.notReviewed, color: 'var(--text-muted)' },
        ].map(s => (
          <div key={s.label} className="card px-4 py-4">
            <p className="text-xs mb-1" style={{ color: 'var(--text-muted)' }}>{s.label}</p>
            <p className="font-bold text-2xl" style={{ color: s.color }}>{s.value}</p>
          </div>
        ))}
      </div>

      <div className="card overflow-hidden">
        <table className="w-full text-sm">
          <thead>
            <tr style={{ background: 'var(--surface-2)', borderBottom: '1px solid var(--border)' }}>
              {['Client', 'Health', 'Last Review', 'Last Action'].map(h => (
                <th key={h} className="text-left px-4 py-3 text-xs font-semibold uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => {
              const h = r.health ? HEALTH_DISPLAY[r.health] : null;
              return (
                <tr key={r.clientId} className="hover:bg-[var(--surface-2)] cursor-pointer transition-colors"
                  style={{
                    borderBottom: i < rows.length - 1 ? '1px solid var(--border)' : 'none',
                    background: r.health === 'action_required' ? 'rgba(239,68,68,0.06)' : r.health === 'needs_attention' ? 'rgba(245,158,11,0.06)' : undefined,
                  }}>
                  <td className="px-4 py-3 font-medium">
                    <div className="flex items-center gap-3 flex-wrap">
                      <Link href={`/admin/activity-log/client/${r.clientId}`} className="hover:underline">{r.clientName}</Link>
                      <ClientQuickLinks clientId={r.clientId} clientName={r.clientName} adAccountLink={r.adAccountLink} showDashboard />
                    </div>
                  </td>
                  <td className="px-4 py-3">
                    {h ? <span className="font-semibold" style={{ color: h.color }}>{h.emoji} {h.label}</span> : <span style={{ color: 'var(--text-muted)' }}>— Not Reviewed</span>}
                  </td>
                  <td className="px-4 py-3" style={{ color: 'var(--text-muted)' }}>{r.lastReview ?? '—'}</td>
                  <td className="px-4 py-3" style={{ color: 'var(--text-muted)' }}>{r.lastAction ?? '—'}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ── Main Page ─────────────────────────────────────────────────────────────────
// side: which clients this is Client Success for — AV (in-home estimates) or ALF (tours). Everything
// on the page is the same for both; only the clients, and what an appointment is called, differ.
export default function ClientSuccess({ side }: { side: Side }) {
  const { data: session, status } = useSession();
  const user = session?.user as any;
  const router = useRouter();
  const [clients, setClients] = useState<ClientRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [dragging, setDragging] = useState<number | null>(null);
  const [selectedClient, setSelectedClient] = useState<ClientRow | null>(null);
  const [view, setView] = useState<'overview' | 'kanban' | 'map' | 'meta' | 'months' | 'internal' | 'activitylog' | 'leads'>('overview');
  const [ghlOpps, setGhlOpps] = useState<any[]>([]);
  const [syncing, setSyncing] = useState(false);
  // Why the page might be missing data — previously a failed load just rendered
  // an empty tracker, and a not-configured GHL key quietly changed a button label.
  const [loadError, setLoadError] = useState<string | null>(null);
  const [ghlError, setGhlError] = useState<string | null>(null);
  // The agency's own pipeline loads on its own: only the Journey board needs it, so
  // nothing else waits for it.
  const [ghlLoaded, setGhlLoaded] = useState(false);
  // How many times the page has looked again for newer live figures.
  const [polls, setPolls] = useState(0);

  useEffect(() => {
    if (status === 'unauthenticated' || (session && user?.role !== 'admin')) router.push('/login');
  }, [status, session, router]);

  const loadOverview = useCallback(async (refresh = false, poll = false) => {
    if (status !== 'authenticated') return;
    if (!poll) setPolls(0);
    try {
      // refresh skips the 10-minute Meta cache (a failed refresh still shows the last good figure)
      const res = await fetch(`/api/admin/overview?side=${side}${refresh ? '&refresh=1' : ''}`);
      const data = await res.json().catch(() => null);
      if (Array.isArray(data)) {
        setClients(data);
        setLoadError(null);
      } else {
        setLoadError(data?.error ? String(data.error) : `the server returned ${res.status}`);
      }
    } catch (e: any) {
      setLoadError(`couldn't reach the server (${e?.message ?? e})`);
    } finally {
      setLoading(false);
      if (poll) setPolls(n => n + 1);
    }
  }, [status, side]);

  const loadAgencyPipeline = useCallback(async () => {
    if (status !== 'authenticated') return;
    try {
      const res = await fetch('/api/admin/agency-pipeline');
      if (res.ok) {
        const ghl = await res.json();
        if (ghl.configured && ghl.opportunities) setGhlOpps(ghl.opportunities);
        // configured:false + error means the agency key isn't set (a merely
        // unset location/pipeline comes back without `error` and isn't a fault).
        setGhlError(!ghl.configured && ghl.error ? String(ghl.error) : null);
      }
    } catch {
      // Journey stages fall back to time-based guesses; nothing else uses this.
    } finally {
      setGhlLoaded(true);
    }
  }, [status]);

  useEffect(() => { loadOverview(); loadAgencyPipeline(); }, [loadOverview, loadAgencyPipeline]);

  // The server answers with what it has kept and refreshes anything out of date behind
  // the response — pick the new numbers up when they land.
  const updating = polls < LIVE_MAX_POLLS && clients.some(c => c.live_refreshing);
  useEffect(() => {
    if (status !== 'authenticated' || syncing || !updating) return;
    const t = setTimeout(() => loadOverview(false, true), LIVE_POLL_MS);
    return () => clearTimeout(t);
  }, [status, syncing, updating, polls, loadOverview]);

  function handleUpdate(id: number, patch: Partial<ClientRow>) {
    setClients(cs => cs.map(c => c.id === id ? { ...c, ...patch } : c));
  }

  function getGHLOpp(c: ClientRow) {
    return ghlOpps.find(o =>
      o.name.toLowerCase().includes(c.name.toLowerCase()) ||
      c.name.toLowerCase().includes(o.name.toLowerCase())
    );
  }

  function getEffectiveStage(c: ClientRow): string {
    // A manually-set stage (drag-and-drop, or At Risk/Churned) always wins —
    // otherwise cards synced to a live GHL opportunity would snap right back
    // to their GHL stage on every render, making them undraggable. Only fall
    // back to the GHL-derived or time-based stage when nothing's been set yet.
    if (c.client_status === 'At Risk' || c.client_status === 'Churned') return c.client_status;
    if (c.client_status && KANBAN_STAGES.find(s => s.key === c.client_status)) return c.client_status;
    const opp = getGHLOpp(c);
    if (opp) return GHL_STAGE_MAP[opp.stageId] ?? autoStage(c);
    return autoStage(c);
  }

  async function moveToStage(clientId: number, stage: string) {
    handleUpdate(clientId, { client_status: stage } as any);
    await fetch('/api/admin/overview', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: clientId, client_status: stage }),
    });
  }

  async function syncGHL() {
    setSyncing(true);
    await Promise.all([loadOverview(true), loadAgencyPipeline()]);
    setSyncing(false);
  }

  // Only the sign-in check holds the whole page up. The tabs that don't use the client
  // rows (Lead Tracker, Map, Media Buyer) are usable at once, and the rest say what
  // they're waiting for instead of the whole screen doing so.
  if (status !== 'authenticated') return (
    <div className="min-h-screen flex items-center justify-center" style={{ background: 'var(--background)' }}>
      <p className="text-sm" style={{ color: 'var(--text-muted)' }}>Loading tracker…</p>
    </div>
  );

  const active = clients.filter(c => c.client_status !== 'Churned');
  // Numbers that are still old after the page stopped looking for newer ones (or that a
  // refresh behind the scenes didn't manage to replace) — worth saying so.
  const oldestLiveMin = active.length
    ? Math.round(Math.max(...active.map(c => c.live_age_ms ?? 0)) / 60000)
    : 0;

  return (
    <div className="min-h-screen" style={{ background: 'var(--background)' }}>
      {/* Nav */}
      <nav className="border-b px-6 py-4 flex items-center justify-between flex-wrap gap-y-3 sticky top-0 z-10"
        style={{ borderColor: 'var(--border)', background: 'var(--surface)' }}>
        <div className="flex items-center gap-4">
          <Link href="/admin/home" className="text-sm hover:opacity-70" style={{ color: 'var(--text-muted)' }}>Home</Link>
          <span style={{ color: 'var(--border)' }}>|</span>
          <span className="font-semibold flex items-center gap-2">
            <BarChart2 size={15} style={{ color: 'var(--accent)' }} /> {SIDE_LABEL[side]} Client Success
          </span>
          {/* The two sides of Client Success — same views, different clients */}
          <div className="flex rounded-lg p-0.5 gap-0.5" style={{ background: 'var(--surface-2)', border: '1px solid var(--border)' }}>
            {SIDES.map(sd => (
              <Link key={sd} href={SIDE_PATH[sd]} aria-current={side === sd ? 'page' : undefined}
                className="px-3 py-1 rounded-md text-xs font-semibold transition-all"
                style={{ background: side === sd ? 'var(--accent)' : 'transparent', color: side === sd ? '#fff' : 'var(--text-muted)' }}>
                {SIDE_LABEL[sd]}
              </Link>
            ))}
          </div>
          {user?.canViewFinancials && (
            <Link href="/admin/sales" className="text-sm hover:opacity-70 flex items-center gap-1" style={{ color: 'var(--text-muted)' }}>
              <TrendingUp size={13} /> Sales
            </Link>
          )}
          {!loading && <span className="text-sm font-semibold" style={{ color: 'var(--green)' }}>{sumRetainer(active)} MRR</span>}
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          {updating ? (
            <span className="text-xs flex items-center gap-1.5" style={{ color: 'var(--text-muted)' }} title="Showing the last numbers while newer ones are fetched from GoHighLevel and Meta">
              <RefreshCw size={11} className="animate-spin" /> Updating live numbers…
            </span>
          ) : oldestLiveMin >= 5 && (
            <span className="text-xs" style={{ color: 'var(--yellow)' }} title="Fetching newer numbers in the background didn't finish — press Sync GHL to pull them now">
              Numbers from {oldestLiveMin} min ago
            </span>
          )}
          {/* View tabs */}
          <div className="flex rounded-lg p-0.5 gap-0.5" style={{ background: 'var(--surface-2)', border: '1px solid var(--border)' }}>
            {([
              { key: 'overview',  label: 'Overview',  icon: <Table2 size={13} /> },
              { key: 'kanban',    label: 'Journey',   icon: <Kanban size={13} /> },
              { key: 'map',       label: 'Map',       icon: <MapPin size={13} /> },
              { key: 'meta',      label: 'Meta Health', icon: <Activity size={13} /> },
              { key: 'months',    label: 'Months',    icon: <Calendar size={13} /> },
              { key: 'internal',  label: 'Internal',  icon: <DollarSign size={13} /> },
              { key: 'activitylog', label: 'Media Buyer', icon: <ClipboardList size={13} /> },
              { key: 'leads',     label: 'Lead Tracker', icon: <Inbox size={13} /> },
            ] as const).map(v => (
              <button key={v.key} onClick={() => setView(v.key)}
                className="px-3 py-1.5 rounded-md text-xs font-medium flex items-center gap-1.5 transition-all"
                style={{ background: view === v.key ? 'var(--accent)' : 'transparent', color: view === v.key ? '#fff' : 'var(--text-muted)' }}>
                {v.icon} {v.label}
              </button>
            ))}
          </div>
          {/* Onboard a client straight onto this side of Client Success */}
          <Link href={`/admin/onboard?side=${side}`} className="btn-ghost text-sm flex items-center gap-1.5" title={`Onboard a new ${SIDE_LABEL[side]} client`}>
            <Plus size={13} /> Onboard
          </Link>
          <button onClick={syncGHL} disabled={syncing} className="btn-ghost text-sm flex items-center gap-1.5">
            <RefreshCw size={13} className={syncing ? 'animate-spin' : ''} />
            {ghlOpps.length > 0 ? `GHL (${ghlOpps.length})` : 'Sync GHL'}
          </button>
        </div>
      </nav>

      <div className="px-6 py-6">
        {/* The sync banner is about Meta/GHL data — the map doesn't use it, and Meta Health goes deeper */}
        {/* Failed payments on a client's ad account: the ads have stopped (or are about to). The Lead Tracker tab shows its own copy. */}
        {view !== 'leads' && <BillingAlerts variant="banner" side={side} />}

        {loading && ['overview', 'kanban', 'meta', 'months', 'internal'].includes(view) && (
          <p className="text-sm py-16 text-center" style={{ color: 'var(--text-muted)' }}>Loading client data…</p>
        )}

        {!loading && view !== 'map' && view !== 'meta' && view !== 'leads' && <SyncIssuesBanner clients={clients} loadError={loadError} ghlError={ghlError} />}

        {!loading && view === 'overview' && <OverviewTable clients={clients} onSelect={setSelectedClient} side={side} />}

        {view === 'map' && <ClientAreaMap side={side} />}

        {/* the agency's own ad account (Sales Tracker) is checked once, on the AV side */}
        {!loading && view === 'meta' && <MetaHealthView clients={clients} isOwner={side === 'av' && !!user?.canViewFinancials} />}

        {!loading && view === 'months' && <MonthView clients={clients} onSelect={setSelectedClient} side={side} />}

        {!loading && view === 'internal' && <InternalView clients={clients} />}

        {view === 'activitylog' && <MediaBuyerSummary side={side} />}

        {/* Read-only mirror of every client's GoHighLevel leads — see components/leadTracker */}
        {view === 'leads' && <LeadTrackerSection side={side} />}

        {/* ── Journey / Kanban ─────────────────────────────────────── */}
        {/* Cards sit in the stage HighLevel says, so the board waits for it rather than shuffling when it arrives. */}
        {!loading && view === 'kanban' && !ghlLoaded && (
          <p className="text-sm py-16 text-center" style={{ color: 'var(--text-muted)' }}>Loading GoHighLevel stages…</p>
        )}
        {!loading && view === 'kanban' && ghlLoaded && (
          <div className="flex gap-4 overflow-x-auto pb-4" style={{ minHeight: 600 }}>
            {KANBAN_STAGES.map(stage => {
              const stageClients = clients.filter(c => getEffectiveStage(c) === stage.key);
              return (
                <div key={stage.key} className="shrink-0 flex flex-col rounded-xl"
                  style={{ width: 260, background: 'var(--surface)', border: '1px solid var(--border)' }}
                  onDragOver={e => e.preventDefault()}
                  onDrop={e => { e.preventDefault(); if (dragging !== null) moveToStage(dragging, stage.key); setDragging(null); }}>
                  <div className="p-3 border-b" style={{ borderColor: 'var(--border)' }}>
                    <div className="flex items-center justify-between mb-0.5">
                      <div className="flex items-center gap-2">
                        <div className="w-2 h-2 rounded-full" style={{ background: stage.color }} />
                        <span className="font-semibold text-sm">{stage.label}</span>
                        {stage.ghl && <span className="text-xs px-1.5 py-0.5 rounded" style={{ background: 'rgba(13,155,110,0.12)', color: 'var(--accent)' }}>GHL</span>}
                      </div>
                      <span className="text-xs px-2 py-0.5 rounded-full font-medium" style={{ background: `${stage.color}22`, color: stage.color }}>{stageClients.length}</span>
                    </div>
                    <p className="text-xs" style={{ color: 'var(--text-muted)' }}>{stage.desc}</p>
                  </div>
                  <div className="flex-1 p-2.5 space-y-2.5 overflow-y-auto">
                    {stageClients.length === 0 && (
                      <div className="text-center py-6 text-xs" style={{ color: 'var(--text-muted)', opacity: 0.4 }}>Empty</div>
                    )}
                    {stageClients.map(c => (
                      <div key={c.id} draggable onDragStart={() => setDragging(c.id)} onDragEnd={() => setDragging(null)} className="cursor-grab active:cursor-grabbing">
                        <KanbanCard c={c} onUpdate={handleUpdate} ghlStage={getGHLOpp(c)?.stageName} onClick={() => setSelectedClient(c)} side={side} />
                      </div>
                    ))}
                  </div>
                  {dragging !== null && !stageClients.find(c => c.id === dragging) && (
                    <div className="mx-2.5 mb-2.5 border-2 border-dashed rounded-lg p-2 text-center text-xs" style={{ borderColor: stage.color, color: stage.color }}>
                      Move here
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Call Notes Drawer */}
      {selectedClient && (
        <div className="fixed inset-0 z-50 flex justify-end" style={{ background: 'rgba(0,0,0,0.5)' }}
          onClick={e => { if (e.target === e.currentTarget) setSelectedClient(null); }}>
          <div className="w-full max-w-2xl h-full overflow-y-auto flex flex-col"
            style={{ background: 'var(--background)', borderLeft: '1px solid var(--border)' }}>
            <div className="sticky top-0 z-10 flex items-center justify-between px-6 py-4 border-b"
              style={{ background: 'var(--surface)', borderColor: 'var(--border)' }}>
              <div className="flex items-center gap-3">
                <div className="w-9 h-9 rounded-lg flex items-center justify-center text-white font-bold" style={{ background: 'var(--accent)' }}>
                  {selectedClient.name.charAt(0)}
                </div>
                <div>
                  <p className="font-semibold">{selectedClient.name}</p>
                  <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                    {tenure(daysSinceLaunch(selectedClient))} · {getEffectiveStage(selectedClient)}
                    {selectedClient.latest_sentiment && ` · ${SENTIMENT_CONFIG[selectedClient.latest_sentiment]?.label}`}
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <Link href={`/dashboard/${selectedClient.id}`} className="btn-ghost text-sm flex items-center gap-1.5">
                  Full Dashboard <ChevronRight size={13} />
                </Link>
                <button onClick={() => setSelectedClient(null)} className="hover:opacity-70" style={{ color: 'var(--text-muted)' }}>
                  <X size={18} />
                </button>
              </div>
            </div>
            <div className="p-6">
              <CallNotesSection clientId={selectedClient.id} isAdmin={true} />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
