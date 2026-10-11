// Minimal timezone arithmetic on top of Intl — no date library is installed.
// Everything here is pure (no I/O, no "now"), which is what makes the call-back
// standards in due.ts testable across DST boundaries.

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    // hourCycle 'h23' (not hour12:false) — the latter renders midnight as "24".
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    formatters.set(tz, f);
  }
  return f;
}

export interface WallClock {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
  second: number;
}

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

// The wall-clock reading in `tz` at an absolute instant.
export function zonedParts(instantMs: number, tz: string): WallClock {
  const out: Record<string, number> = {};
  for (const p of formatter(tz).formatToParts(new Date(instantMs))) {
    if (p.type !== 'literal') out[p.type] = Number(p.value);
  }
  return { year: out.year, month: out.month, day: out.day, hour: out.hour, minute: out.minute, second: out.second };
}

// The absolute instant at which `tz`'s wall clock reads `wall`. Day/month
// overflow normalises (day 32 → next month), which callers rely on to step
// "tomorrow". A time that doesn't exist (spring-forward gap) lands an hour
// later; an ambiguous one (fall-back) resolves to the first occurrence.
export function zonedWallToInstantMs(wall: Partial<WallClock> & Pick<WallClock, 'year' | 'month' | 'day'>, tz: string): number {
  const target = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour ?? 0, wall.minute ?? 0, wall.second ?? 0);
  let t = target;
  for (let i = 0; i < 3; i++) {
    const p = zonedParts(t, tz);
    const shown = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    const diff = target - shown;
    if (diff === 0) break;
    t += diff;
  }
  return t;
}
