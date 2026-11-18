'use client';
// Small shared pieces for the Lead Tracker screens. Markup and tokens are the
// ones the rest of the dashboard already uses (see app/admin/tracker/page.tsx).

import { createContext, useContext } from 'react';
import { AlertTriangle, Loader2 } from 'lucide-react';
import type { Flag, FlagKey } from '@/lib/leadTracker/flags';
import {
  STAGE_COLORS, STAGE_KEYS, StageKey, UNMAPPED_COLOR, UNMAPPED_LABEL, stageLabelsFor, stageShortFor,
} from '@/lib/leadTracker/stages';
import type { RateDto, StageCounts } from '@/lib/leadTracker/types';
import type { Side } from '@/lib/side';

// Which side of Client Success the Lead Tracker is showing, so a facility's stages read "Tour booked" /
// "Toured" / "Moved in" where AV's read "Booked" / "Showed" / "Won". Provided by LeadTrackerSection.
export const SideContext = createContext<Side | undefined>(undefined);
export const useStageLabels = () => stageLabelsFor(useContext(SideContext));
export const useStageShort = () => stageShortFor(useContext(SideContext));

// ── Fetch helper ─────────────────────────────────────────────────────────────
export async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  });
  let body: unknown = null;
  try { body = await res.json(); } catch { /* not JSON */ }
  if (!res.ok) {
    const msg = (body as { error?: string } | null)?.error;
    throw new Error(msg ?? `The server returned ${res.status}.`);
  }
  return body as T;
}

// ── Formatting ───────────────────────────────────────────────────────────────
// Times render in the viewer's own timezone (no timeZone option = the browser's).
export function fmtDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

export function fmtDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

export function fmtDuration(ms: number): string {
  const m = Math.max(0, ms) / 60_000;
  if (m < 1) return '<1 min';
  if (m < 60) return `${Math.round(m)} min`;
  const h = m / 60;
  if (h < 48) return `${h < 10 ? h.toFixed(1) : Math.round(h)} h`;
  const d = h / 24;
  return `${Math.round(d)} d`;
}

export function fmtAgo(iso: string | null | undefined, asOfMs: number): string {
  if (!iso) return 'Never';
  return `${fmtDuration(asOfMs - Date.parse(iso))} ago`;
}

export function fmtRate(r: RateDto): string {
  return r.pct === null ? 'n/a' : `${Math.round(r.pct)}%`;
}

// ── Stage + flag pills ───────────────────────────────────────────────────────
export function StageBadge({ stage, raw }: { stage: StageKey | null; raw?: string | null }) {
  const labels = useStageLabels();
  const color = stage ? STAGE_COLORS[stage] : UNMAPPED_COLOR;
  return (
    <span
      className="text-xs px-2 py-0.5 rounded-full font-medium whitespace-nowrap"
      style={{ background: `${color}22`, color }}
      title={raw ? `GoHighLevel stage: ${raw}` : undefined}
    >
      {stage ? labels[stage] : UNMAPPED_LABEL}
    </span>
  );
}

// The lead's own GoHighLevel stage name ("Attempt 2"), shown beside the tracker
// stage when it says something the tracker stage doesn't — several GHL stages
// can share one tracker stage, and this is how Attempt 1 / 2 / 3 stay apart.
export function RawStageHint({ stage, raw }: { stage: StageKey | null; raw: string | null | undefined }) {
  const labels = useStageLabels();
  const name = raw?.trim();
  if (!name) return null;
  if (stage && name.toLowerCase() === labels[stage].toLowerCase()) return null;
  return (
    <span className="text-xs truncate" style={{ color: 'var(--text-muted)', maxWidth: 170 }} title={`GoHighLevel stage: ${name}`}>
      {name}
    </span>
  );
}

const FLAG_COLOR: Record<FlagKey, string> = {
  sync_error: 'var(--red)',
  leads_waiting: 'var(--red)',
  no_recent_leads: 'var(--red)',
  results_missing: 'var(--yellow)',
  needs_mapping: 'var(--yellow)',
  // While a billing problem stands the ads are (or are about to be) off.
  meta_billing: 'var(--red)',
  meta_account: 'var(--yellow)',
  low_contact_rate: 'var(--yellow)',
  low_booking_rate: 'var(--yellow)',
  low_show_rate: 'var(--yellow)',
};

export function FlagBadge({ flag }: { flag: Flag }) {
  const color = FLAG_COLOR[flag.key];
  return (
    <span
      className="text-xs px-2 py-0.5 rounded-full font-medium whitespace-nowrap inline-flex items-center gap-1 cursor-help"
      style={{ background: `color-mix(in srgb, ${color} 16%, transparent)`, color }}
      title={flag.detail}
    >
      <AlertTriangle size={10} /> {flag.label}
    </span>
  );
}

// ── Stage summary bar (clickable segments) ───────────────────────────────────
export function StageSummaryBar({
  counts, active, onPick,
}: {
  counts: StageCounts;
  active: StageKey | 'unmapped' | undefined;
  onPick: (stage: StageKey | 'unmapped' | undefined) => void;
}) {
  const labels = useStageLabels();
  const keys: (StageKey | 'unmapped')[] = [...STAGE_KEYS, 'unmapped'];
  const total = keys.reduce((n, k) => n + counts[k], 0);
  const color = (k: StageKey | 'unmapped') => (k === 'unmapped' ? UNMAPPED_COLOR : STAGE_COLORS[k]);
  const label = (k: StageKey | 'unmapped') => (k === 'unmapped' ? UNMAPPED_LABEL : labels[k]);

  return (
    <div className="card p-4">
      <div className="flex h-3 rounded-full overflow-hidden mb-3" style={{ background: 'var(--surface-2)' }}>
        {total > 0 && keys.filter((k) => counts[k] > 0).map((k) => (
          <button
            key={k}
            onClick={() => onPick(active === k ? undefined : k)}
            title={`${label(k)}: ${counts[k]}`}
            className="h-full transition-opacity hover:opacity-80"
            style={{
              width: `${(counts[k] / total) * 100}%`,
              background: color(k),
              opacity: active && active !== k ? 0.35 : 1,
            }}
            aria-label={`${label(k)}: ${counts[k]}`}
          />
        ))}
      </div>
      <div className="flex flex-wrap gap-1.5">
        {keys.filter((k) => k !== 'unmapped' || counts.unmapped > 0).map((k) => {
          const on = active === k;
          return (
            <button
              key={k}
              onClick={() => onPick(on ? undefined : k)}
              className="text-xs px-2.5 py-1 rounded-full font-medium flex items-center gap-1.5 transition-colors"
              style={{
                background: on ? `${color(k)}33` : 'var(--surface-2)',
                border: `1px solid ${on ? color(k) : 'var(--border)'}`,
                color: on ? color(k) : 'var(--text-muted)',
              }}
            >
              <span className="w-2 h-2 rounded-full" style={{ background: color(k) }} />
              {label(k)}
              <span style={{ color: 'var(--text)' }}>{counts[k]}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function Spinner({ label = 'Loading…' }: { label?: string }) {
  return (
    <p className="p-6 text-sm flex items-center gap-2" style={{ color: 'var(--text-muted)' }}>
      <Loader2 size={14} className="animate-spin" /> {label}
    </p>
  );
}

export function ErrorNote({ message }: { message: string }) {
  return (
    <div className="card p-4 flex items-start gap-3" style={{ borderColor: 'var(--red)' }}>
      <AlertTriangle size={16} style={{ color: 'var(--red)', marginTop: 1 }} />
      <p className="text-sm" style={{ color: 'var(--red)' }}>{message}</p>
    </div>
  );
}
