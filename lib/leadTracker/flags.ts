// Per-client problem flags for the Client overview. Pure: the store gathers the
// counts (in SQL) and hands them in, so every threshold boundary is testable.
//
// Ages are measured as of the client's last successful sync, not "now": on a
// 5-minute poll a lead can't truthfully be called "waiting 5 minutes" just
// because the poll hasn't run yet.

import { Funnel, Rate, isBelowTarget } from './rates';
import { MIN_LEADS_FOR_RATE_FLAGS, TrackerSettings } from './settings';

export type FlagKey =
  | 'no_recent_leads'
  | 'leads_waiting'
  | 'low_contact_rate'
  | 'low_booking_rate'
  | 'low_show_rate'
  | 'results_missing'
  | 'sync_error'
  | 'needs_mapping'
  | 'meta_billing'
  | 'meta_account';

export interface Flag {
  key: FlagKey;
  label: string;
  // Plain-English reason, shown as the badge tooltip.
  detail: string;
}

export const STALE_SYNC_MINUTES = 30;

export interface FlagInput {
  settings: TrackerSettings;
  funnel: Funnel;
  // Leads created inside the selected window.
  leadsInWindow: number;
  // Leads created in the last `noRecentLeadsDays` days (independent of the window).
  leadsInRecentDays: number;
  // Open leads currently in New for longer than the threshold, as of last sync.
  waitingCount: number;
  oldestWaitingMinutes: number | null;
  // Open leads in Showed for longer than the threshold.
  resultsMissingCount: number;
  oldestResultsMissingDays: number | null;
  sync: {
    status: 'never' | 'running' | 'ok' | 'error';
    lastSyncAt: string | null;
    lastError: string | null;
    // minutes since the last successful sync (null = never)
    minutesSinceSuccess: number | null;
  };
  // Every active stage in the client's pipeline has a confirmed mapping.
  mappingComplete: boolean;
  unmappedStages: number;
  // Their names, in pipeline order (so the flag can say WHICH ones).
  unmappedStageNames: string[];
  // The client's Meta ad account has a billing (or account) problem right now.
  metaAlert: { kind: 'billing' | 'account'; severity: 'error' | 'warn'; headline: string; detail: string; since: string | null } | null;
  // clients.date_launched (YYYY-MM-DD), when set.
  dateLaunched: string | null;
  nowIso: string;
  // Rates cover leads from before tracking began (labelled "provisional").
  provisional: boolean;
}

function rateFlag(
  key: FlagKey, label: string, r: Rate, targetPct: number, input: FlagInput,
): Flag | null {
  if (input.leadsInWindow < MIN_LEADS_FOR_RATE_FLAGS) return null;
  if (r.den < input.settings.minSample) return null;
  if (!isBelowTarget(r, targetPct)) return null;
  const actual = r.pct === null ? 'n/a' : `${r.pct.toFixed(0)}%`;
  const caveat = input.provisional
    ? ' This window includes leads from before tracking began, so the figure is provisional.'
    : '';
  return {
    key,
    label,
    detail: `${label}: ${actual} (${r.num} of ${r.den}) is below the ${targetPct}% target.${caveat}`,
  };
}

export function evaluateFlags(input: FlagInput): Flag[] {
  const { settings, sync } = input;
  const flags: Flag[] = [];

  // ── Meta billing: first, because while it is true the ads are (or are about
  //    to be) off and no new leads are coming ──
  if (input.metaAlert) {
    const a = input.metaAlert;
    const since = a.since ? ` Since ${a.since.slice(0, 10)}.` : '';
    flags.push({
      key: a.kind === 'billing' ? 'meta_billing' : 'meta_account',
      label: a.kind === 'billing' ? 'Meta billing' : 'Meta account',
      detail: `${a.headline}. ${a.detail}${since}`,
    });
  }

  // ── Sync health (most important: everything else is only as good as this) ──
  if (sync.status === 'error') {
    flags.push({
      key: 'sync_error',
      label: 'Sync error',
      detail: `The last sync failed${sync.lastError ? `: ${sync.lastError}` : '.'}`,
    });
  } else if (sync.minutesSinceSuccess === null) {
    flags.push({ key: 'sync_error', label: 'Never synced', detail: 'This client has not been synced from GoHighLevel yet.' });
  } else if (sync.minutesSinceSuccess > STALE_SYNC_MINUTES) {
    flags.push({
      key: 'sync_error',
      label: 'Sync stale',
      detail: `The last successful sync was ${Math.round(sync.minutesSinceSuccess)} minutes ago (stale after ${STALE_SYNC_MINUTES}).`,
    });
  }

  // ── Mapping ──
  if (!input.mappingComplete) {
    const n = input.unmappedStages;
    const shown = input.unmappedStageNames.slice(0, 5).map((s) => `"${s}"`);
    const more = input.unmappedStageNames.length - shown.length;
    const which = shown.length > 0 ? `: ${shown.join(', ')}${more > 0 ? ` and ${more} more` : ''}` : '';
    flags.push({
      key: 'needs_mapping',
      label: 'Needs mapping',
      detail: `${n} GoHighLevel stage${n === 1 ? '' : 's'} not mapped to a tracker stage yet${which}. Leads in ${n === 1 ? 'it show' : 'them show'} as Unmapped and rates are not flagged until this is done.`,
    });
  }

  const hasSynced = sync.minutesSinceSuccess !== null;

  // ── No recent leads ──
  if (hasSynced && input.leadsInRecentDays === 0) {
    // A client that only just launched hasn't had time to produce leads.
    const launched = input.dateLaunched ? Date.parse(`${input.dateLaunched}T00:00:00Z`) : NaN;
    const cutoff = Date.parse(input.nowIso) - settings.noRecentLeadsDays * 86_400_000;
    const tooNew = !Number.isNaN(launched) && launched > cutoff;
    if (!tooNew) {
      flags.push({
        key: 'no_recent_leads',
        label: 'No recent leads',
        detail: `No new leads in the last ${settings.noRecentLeadsDays} day${settings.noRecentLeadsDays === 1 ? '' : 's'}.`,
      });
    }
  }

  // ── Leads waiting / results missing (open leads only) ──
  if (input.waitingCount > 0) {
    const age = input.oldestWaitingMinutes !== null ? ` The longest has waited ${fmtMinutes(input.oldestWaitingMinutes)}.` : '';
    flags.push({
      key: 'leads_waiting',
      label: 'Leads waiting',
      detail: `${input.waitingCount} new lead${input.waitingCount === 1 ? ' has' : 's have'} been waiting more than ${settings.leadsWaitingMinutes} minute${settings.leadsWaitingMinutes === 1 ? '' : 's'} for a first call.${age}`,
    });
  }
  if (input.resultsMissingCount > 0) {
    const age = input.oldestResultsMissingDays !== null ? ` The longest has waited ${Math.floor(input.oldestResultsMissingDays)} days.` : '';
    flags.push({
      key: 'results_missing',
      label: 'Results missing',
      detail: `${input.resultsMissingCount} lead${input.resultsMissingCount === 1 ? '' : 's'} showed up more than ${settings.resultsMissingDays} day${settings.resultsMissingDays === 1 ? '' : 's'} ago and the client hasn't reported a result.${age}`,
    });
  }

  // ── Rates — only judged on a fully mapped client with a real sample ──
  if (input.mappingComplete && hasSynced) {
    const f = input.funnel;
    const c = rateFlag('low_contact_rate', 'Low contact rate', f.contact, settings.targetContactPct, input);
    const b = rateFlag('low_booking_rate', 'Low booking rate', f.booking, settings.targetBookingPct, input);
    const s = rateFlag('low_show_rate', 'Low show rate', f.show, settings.targetShowPct, input);
    for (const x of [c, b, s]) if (x) flags.push(x);
  }

  return flags;
}

export function fmtMinutes(m: number): string {
  if (m < 60) return `${Math.max(0, Math.round(m))} min`;
  const h = m / 60;
  if (h < 48) return `${h.toFixed(h < 10 ? 1 : 0)} h`;
  return `${Math.floor(h / 24)} days`;
}
