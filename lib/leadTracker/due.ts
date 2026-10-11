// When a lead is due a call, given its stage's call-back standard. Pure.
//
//   minutes / hours  → the instant it entered the stage, plus N
//   same_day         → the end of the calendar day it entered the stage (in
//                      the configured timezone)
//   business_days    → N weekdays later, same time of day (Mon–Fri; a lead that
//                      entered on a weekend starts counting from Monday 00:00)
//   none             → no clock (informational standard)

import { Standard } from './settings';
import { StageKey } from './stages';
import { WallClock, zonedParts, zonedWallToInstantMs } from './tz';

const DAY_MS = 24 * 60 * 60 * 1000;

export function endOfLocalDayMs(instantMs: number, tz: string): number {
  const p = zonedParts(instantMs, tz);
  // Day overflow normalises, so "day + 1" is always tomorrow.
  return zonedWallToInstantMs({ year: p.year, month: p.month, day: p.day + 1 }, tz) - 1;
}

export function addBusinessDaysMs(instantMs: number, n: number, tz: string): number {
  const p = zonedParts(instantMs, tz);
  let date = Date.UTC(p.year, p.month - 1, p.day);
  let hour = p.hour, minute = p.minute, second = p.second;

  const dow = new Date(date).getUTCDay();
  if (dow === 6 || dow === 0) {
    // Entered on a weekend: the clock starts Monday morning.
    date += (dow === 6 ? 2 : 1) * DAY_MS;
    hour = 0; minute = 0; second = 0;
  }

  let remaining = Math.max(0, Math.floor(n));
  while (remaining > 0) {
    date += DAY_MS;
    const d = new Date(date).getUTCDay();
    if (d !== 0 && d !== 6) remaining -= 1;
  }

  const out = new Date(date);
  const wall: WallClock = {
    year: out.getUTCFullYear(), month: out.getUTCMonth() + 1, day: out.getUTCDate(),
    hour, minute, second,
  };
  return zonedWallToInstantMs(wall, tz);
}

export function computeCallbackDueAt(
  stage: StageKey | null,
  stageChangedAtIso: string,
  standards: Record<StageKey, Standard>,
  tz: string,
): string | null {
  if (!stage) return null;
  const s = standards[stage];
  if (!s || s.unit === 'none') return null;
  const start = Date.parse(stageChangedAtIso);
  if (Number.isNaN(start)) return null;

  let due: number;
  switch (s.unit) {
    case 'minutes': due = start + s.value * 60_000; break;
    case 'hours': due = start + s.value * 3_600_000; break;
    case 'same_day': due = endOfLocalDayMs(start, tz); break;
    case 'business_days': due = addBusinessDaysMs(start, s.value, tz); break;
    default: return null;
  }
  return new Date(due).toISOString();
}
