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

// The two things Meta's "lead" total is made of: leads from an on-Facebook Instant Form, and
// "Lead" events from a website — the Pixel, or the Conversions API (which is how GoHighLevel's
// Facebook integration can send a lead back to Meta). Meta also reports custom events whose
// names merely contain "lead" (GoHighLevel stage events and the like); those are not leads.
const INSTANT_FORM_TYPES = ['onsite_conversion.lead_grouped', 'leadgen_grouped'];
const WEBSITE_TYPES = ['offsite_conversion.fb_pixel_lead'];

export interface LeadSources { instantForm: number; website: number }

export function leadSources(byType: LeadTypeTotals | undefined): LeadSources | null {
  const first = (types: string[]) => {
    for (const t of types) if ((byType?.[t] ?? 0) > 0) return Math.round(byType![t]);
    return 0;
  };
  const instantForm = first(INSTANT_FORM_TYPES);
  const website = first(WEBSITE_TYPES);
  return instantForm + website > 0 ? { instantForm, website } : null;
}

// What Meta's "lead" total is made of, as a phrase — "18 Instant Form (on-Facebook) leads and
// 18 website Pixel / Conversions API leads" — or null when Meta doesn't say.
export function describeLeadParts(byType: LeadTypeTotals | undefined): string | null {
  const s = leadSources(byType);
  if (!s) return null;
  const plural = (n: number) => (n === 1 ? '' : 's');
  const parts: string[] = [];
  if (s.instantForm > 0) parts.push(`${s.instantForm} Instant Form (on-Facebook) lead${plural(s.instantForm)}`);
  if (s.website > 0) parts.push(`${s.website} website Pixel / Conversions API lead${plural(s.website)}`);
  return parts.join(' and ');
}

// "About the same as", for counts that are only a handful.
const matches = (n: number, of: number) => n > 0 && Math.abs(n - of) <= Math.max(1, Math.round(of * 0.2));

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
  if (parts) s += ` Meta's total is ${parts}.`;
  const src = leadSources(byType);
  if (src && matches(src.instantForm, ghlTotal) && matches(src.website, ghlTotal)) {
    s += ` Each of those lines up with GoHighLevel's ${ghlTotal}, so the same people are counted twice — once as an Instant Form lead and again as a website "Lead" event (often the one GoHighLevel's Facebook integration sends back to Meta for every new lead).`;
  }
  if (a.doubleDays >= 3) s += ` On ${a.doubleDays} of the ${a.comparedDays} days GoHighLevel received leads, Meta's count was exactly twice as high.`;
  return s;
}
