// Comparing the leads Meta says it delivered with the leads that reached GoHighLevel.
// Pure (no I/O), so the reasoning can be tested without either service.
//
// Why this exists: for most clients Meta reports almost exactly twice as many leads as
// GoHighLevel receives. "Leads are getting lost on the way in" and "Meta counts every lead
// twice" call for opposite fixes (a GoHighLevel workflow vs. the Pixel / Conversions API
// setup in Meta), and the Meta Health tab used to say only the first.

export type LeadTypeTotals = Record<string, number>;

export function addLeadTypes(list: readonly (LeadTypeTotals | undefined)[]): LeadTypeTotals {
  const out: LeadTypeTotals = {};
  for (const t of list) for (const [k, v] of Object.entries(t ?? {})) out[k] = (out[k] ?? 0) + v;
  return out;
}

const PART_LABELS: Record<string, string> = {
  'onsite_conversion.lead_grouped': 'Instant Form (on-Facebook) leads',
  leadgen_grouped: 'Instant Form (on-Facebook) leads',
  'offsite_conversion.fb_pixel_lead': 'website Pixel / Conversions API leads',
};

// What Meta's "lead" total is made of, as a phrase — "18 Instant Form (on-Facebook) leads and
// 18 website Pixel / Conversions API leads" — or null when Meta only reported the total.
export function describeLeadParts(byType: LeadTypeTotals | undefined): string | null {
  const parts = Object.entries(byType ?? {})
    .filter(([type, n]) => type !== 'lead' && n > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  if (parts.length === 0) return null;
  const words = parts.map(([type, n]) => `${Math.round(n)} ${PART_LABELS[type] ?? `"${type}" events`}`);
  return words.length === 1 ? words[0] : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
}

// The calendar day (YYYY-MM-DD) an instant falls on in `timeZone` — UTC when the runtime
// doesn't know that zone's name. null when `iso` isn't a date.
export function localDay(iso: string, timeZone: string): string | null {
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return null;
  const make = (tz: string) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
  let fmt: Intl.DateTimeFormat;
  try {
    fmt = make(timeZone);
  } catch {
    fmt = make('UTC');
  }
  const p: Record<string, string> = {};
  for (const part of fmt.formatToParts(t)) p[part.type] = part.value;
  return `${p.year}-${p.month}-${p.day}`;
}

export function countByDay(timestamps: readonly string[], timeZone: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const ts of timestamps) {
    const day = localDay(ts, timeZone);
    if (day) out.set(day, (out.get(day) ?? 0) + 1);
  }
  return out;
}

export interface DoublingAssessment {
  doubled: boolean;
  ratio: number | null; // Meta ÷ GoHighLevel over the whole window
  comparedDays: number; // days GoHighLevel received at least one lead (Meta's daily counts known)
  doubleDays: number; // …of those, days on which Meta counted exactly twice as many
}

// Lost leads leave a ragged gap that differs from client to client; leads reported twice
// leave Meta at about 2× GoHighLevel. Judged on the window's totals — and with fewer than
// three leads there is nothing to judge.
export function assessDoubling(
  metaTotal: number,
  ghlTotal: number,
  metaDaily: readonly { date: string; leads: number }[] | undefined,
  ghlByDay: ReadonlyMap<string, number>,
): DoublingAssessment {
  const ratio = ghlTotal > 0 ? metaTotal / ghlTotal : null;
  let comparedDays = 0;
  let doubleDays = 0;
  if (metaDaily) {
    const meta = new Map(metaDaily.map((d) => [d.date, d.leads]));
    for (const [day, g] of ghlByDay) {
      if (g < 1) continue;
      comparedDays++;
      if (meta.get(day) === 2 * g) doubleDays++;
    }
  }
  const aboutTwice = ratio !== null && ratio >= 1.7 && ratio <= 2.3;
  return { doubled: ghlTotal >= 3 && aboutTwice, ratio, comparedDays, doubleDays };
}

export function describeDoubling(a: DoublingAssessment, metaTotal: number, ghlTotal: number, byType?: LeadTypeTotals): string {
  let s = `Meta counted ${metaTotal} leads in the last 30 days and GoHighLevel received ${ghlTotal} — about double (${(a.ratio ?? 0).toFixed(1)}×). That pattern usually means each lead is reported to Meta twice, not that leads are going missing.`;
  const parts = describeLeadParts(byType);
  if (parts) s += ` Meta's total is made up of ${parts}.`;
  if (a.doubleDays >= 3) s += ` On ${a.doubleDays} of the ${a.comparedDays} days GoHighLevel received leads, Meta's count was exactly twice as high.`;
  return s;
}
