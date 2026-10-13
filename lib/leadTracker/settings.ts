// Lead Tracker settings: shape, defaults and validation. Pure — the single
// settings row itself is read/written in repo.ts.
//
// Every number here is the spec's placeholder, not a measured figure; the
// Settings screen says so and expects them to be replaced with real ones.

import { STAGE_KEYS, StageKey } from './stages';
import { isValidTimeZone } from './tz';

export type StandardUnit = 'minutes' | 'hours' | 'business_days' | 'same_day' | 'none';

export const STANDARD_UNITS: readonly StandardUnit[] = ['minutes', 'hours', 'business_days', 'same_day', 'none'];

// A stage's call-back standard: the sentence people read, plus an optional
// clock the system can actually evaluate. `value` is ignored for same_day/none.
export interface Standard {
  text: string;
  unit: StandardUnit;
  value: number;
}

export interface TrackerSettings {
  noRecentLeadsDays: number;
  leadsWaitingMinutes: number;
  resultsMissingDays: number;
  targetContactPct: number;
  targetBookingPct: number;
  targetShowPct: number;
  // Smallest denominator a rate flag will fire on, on top of the fixed
  // "client has at least 10 leads in the window" rule. 1 disables it.
  minSample: number;
  standards: Record<StageKey, Standard>;
  timezone: string;
  ghlAppBaseUrl: string;
}

// A client needs at least this many leads in the window before any rate flag
// is evaluated (spec). Not editable.
export const MIN_LEADS_FOR_RATE_FLAGS = 10;

export const DEFAULT_STANDARDS: Record<StageKey, Standard> = {
  new: { text: 'Call within 5 minutes', unit: 'minutes', value: 5 },
  // No clock by default: the agency hasn't said how long a lead may sit between
  // attempts. Give it one (hours / same day / …) and attempts that are overdue
  // appear under "Needs a call".
  attempting: { text: 'Keep trying until they respond or it is Dead', unit: 'none', value: 0 },
  contacted: { text: 'Follow up until booked or Dead', unit: 'none', value: 0 },
  booked: { text: 'Confirm the day before', unit: 'none', value: 0 },
  rescheduled: { text: 'Same day, and confirm the day before', unit: 'same_day', value: 0 },
  no_show: { text: 'Call back the same day', unit: 'same_day', value: 0 },
  showed: { text: "Waiting on the client's result", unit: 'none', value: 0 },
  deposit_paid: { text: 'Call within 24 hours', unit: 'hours', value: 24 },
  won: { text: 'None', unit: 'none', value: 0 },
  didnt_close: { text: 'Call within 2 business days', unit: 'business_days', value: 2 },
  dead: { text: 'None (wrong number, not interested, out of area)', unit: 'none', value: 0 },
};

export const DEFAULT_GHL_APP_BASE_URL = 'https://app.gohighlevel.com';

export const DEFAULT_SETTINGS: TrackerSettings = {
  noRecentLeadsDays: 3,
  leadsWaitingMinutes: 5,
  resultsMissingDays: 7,
  targetContactPct: 40,
  targetBookingPct: 30,
  targetShowPct: 70,
  minSample: 5,
  standards: DEFAULT_STANDARDS,
  timezone: 'America/Los_Angeles',
  ghlAppBaseUrl: DEFAULT_GHL_APP_BASE_URL,
};

// Fill any missing stage in a stored standards object from the defaults, so a
// settings row written before a stage existed (or edited by hand) still yields
// a complete map.
export function normalizeStandards(raw: unknown): Record<StageKey, Standard> {
  const out = {} as Record<StageKey, Standard>;
  const src = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  for (const k of STAGE_KEYS) {
    const d = DEFAULT_STANDARDS[k];
    const v = src[k] as Partial<Standard> | undefined;
    if (v && typeof v === 'object' && STANDARD_UNITS.includes(v.unit as StandardUnit)) {
      out[k] = {
        text: typeof v.text === 'string' ? v.text : d.text,
        unit: v.unit as StandardUnit,
        value: Number.isFinite(Number(v.value)) ? Number(v.value) : d.value,
      };
    } else {
      out[k] = { ...d };
    }
  }
  return out;
}

export function normalizeBaseUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'https:') return null;
  if (u.username || u.password) return null;
  if (u.search || u.hash || (u.pathname !== '/' && u.pathname !== '')) return null;
  return u.origin;
}

function intIn(v: unknown, min: number, max: number): number | null {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isFinite(n) || !Number.isInteger(n)) return null;
  return n >= min && n <= max ? n : null;
}

function numIn(v: unknown, min: number, max: number): number | null {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isFinite(n)) return null;
  return n >= min && n <= max ? n : null;
}

export type SettingsPatch = Partial<Omit<TrackerSettings, 'standards'>> & { standards?: Partial<Record<StageKey, Standard>> };

// Strict: unknown keys are rejected rather than ignored, so a typo in the
// client can't silently do nothing.
export function validateSettingsPatch(input: unknown): { ok: true; value: SettingsPatch } | { ok: false; error: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, error: 'Expected an object.' };
  const src = input as Record<string, unknown>;
  const out: SettingsPatch = {};

  const known = new Set([
    'noRecentLeadsDays', 'leadsWaitingMinutes', 'resultsMissingDays',
    'targetContactPct', 'targetBookingPct', 'targetShowPct', 'minSample',
    'standards', 'timezone', 'ghlAppBaseUrl',
  ]);
  for (const k of Object.keys(src)) if (!known.has(k)) return { ok: false, error: `Unknown setting "${k}".` };

  const ints: [keyof SettingsPatch, number, number, string][] = [
    ['noRecentLeadsDays', 1, 60, 'No-recent-leads days must be a whole number from 1 to 60.'],
    ['leadsWaitingMinutes', 1, 1440, 'Leads-waiting minutes must be a whole number from 1 to 1440.'],
    ['resultsMissingDays', 1, 90, 'Results-missing days must be a whole number from 1 to 90.'],
    ['minSample', 1, 100, 'Minimum sample must be a whole number from 1 to 100.'],
  ];
  for (const [key, min, max, msg] of ints) {
    if (src[key as string] === undefined) continue;
    const n = intIn(src[key as string], min, max);
    if (n === null) return { ok: false, error: msg };
    (out as Record<string, unknown>)[key as string] = n;
  }

  const pcts: [keyof SettingsPatch, string][] = [
    ['targetContactPct', 'Contact-rate target'],
    ['targetBookingPct', 'Booking-rate target'],
    ['targetShowPct', 'Show-rate target'],
  ];
  for (const [key, label] of pcts) {
    if (src[key as string] === undefined) continue;
    const n = numIn(src[key as string], 0, 100);
    if (n === null) return { ok: false, error: `${label} must be a percentage from 0 to 100.` };
    (out as Record<string, unknown>)[key as string] = n;
  }

  if (src.timezone !== undefined) {
    if (typeof src.timezone !== 'string' || !isValidTimeZone(src.timezone)) {
      return { ok: false, error: 'Timezone must be a valid IANA zone, e.g. America/Los_Angeles.' };
    }
    out.timezone = src.timezone;
  }

  if (src.ghlAppBaseUrl !== undefined) {
    const n = typeof src.ghlAppBaseUrl === 'string' ? normalizeBaseUrl(src.ghlAppBaseUrl) : null;
    if (!n) return { ok: false, error: 'GHL app URL must be a plain https:// address with no path, e.g. https://app.gohighlevel.com.' };
    out.ghlAppBaseUrl = n;
  }

  if (src.standards !== undefined) {
    if (!src.standards || typeof src.standards !== 'object' || Array.isArray(src.standards)) {
      return { ok: false, error: 'Standards must be an object keyed by stage.' };
    }
    const std: Partial<Record<StageKey, Standard>> = {};
    for (const [k, raw] of Object.entries(src.standards as Record<string, unknown>)) {
      if (!(STAGE_KEYS as readonly string[]).includes(k)) return { ok: false, error: `Unknown stage "${k}" in standards.` };
      const v = raw as Partial<Standard> | null;
      if (!v || typeof v !== 'object') return { ok: false, error: `Standard for "${k}" must be an object.` };
      if (typeof v.text !== 'string' || v.text.length > 200) return { ok: false, error: `Standard text for "${k}" must be text up to 200 characters.` };
      if (!STANDARD_UNITS.includes(v.unit as StandardUnit)) return { ok: false, error: `Standard unit for "${k}" is not valid.` };
      let value = 0;
      if (v.unit === 'minutes' || v.unit === 'hours' || v.unit === 'business_days') {
        const n = intIn(v.value, 1, 100000);
        if (n === null) return { ok: false, error: `Standard for "${k}" needs a whole number of ${String(v.unit).replace('_', ' ')} (1 or more).` };
        value = n;
      }
      std[k as StageKey] = { text: v.text.trim(), unit: v.unit as StandardUnit, value };
    }
    out.standards = std;
  }

  return { ok: true, value: out };
}

export function applySettingsPatch(base: TrackerSettings, patch: SettingsPatch): TrackerSettings {
  const { standards, ...rest } = patch;
  return {
    ...base,
    ...rest,
    standards: standards ? { ...base.standards, ...standards } as Record<StageKey, Standard> : base.standards,
  };
}
