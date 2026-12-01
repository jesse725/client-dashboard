// Every field an AI agent may read or change through /api/agent, and the rules for each. This one list
// drives the validation, what is shown, and the API's own documentation, so they can't drift apart.
//
// The aim is parity with what an admin edits in the dashboard, with three deliberate differences:
//   • API keys and tokens can be SET but never read back (only "••••" and the last four characters);
//   • a client's contact email is read-only — it is that client's sign-in, so changing it would let
//     a different person into their dashboard;
//   • the retainer only exists for a key the owner gave billing access.
// Pure: no database, no request.

import { CLIENT_STATUSES } from '@/lib/clientStatus';
import { SIDES } from '@/lib/side';

export type FieldKind = 'text' | 'money' | 'number' | 'count' | 'bool' | 'date' | 'datetime' | 'url' | 'choice' | 'issueList';

export interface FieldSpec {
  kind: FieldKind;
  choices?: readonly string[];
  required?: boolean; // can't be cleared (null)
  secret?: boolean; // can be set or cleared, never read back
  billing?: boolean; // only for a key with billing access
  readOnly?: string; // why it can't be changed through the API
  help?: string;
}

export type Specs = Readonly<Record<string, FieldSpec>>;

const text: FieldSpec = { kind: 'text' };
const date: FieldSpec = { kind: 'date' };
const url: FieldSpec = { kind: 'url' };

export const CLIENT_FIELDS: Specs = {
  name: { kind: 'text', required: true },
  vertical: { kind: 'choice', choices: SIDES, required: true, help: 'Which Client Success the client is in: av or alf' },
  client_status: { kind: 'choice', choices: CLIENT_STATUSES, required: true, help: '"Month N" also records N months paid; "Churned" records today as the churn date' },
  internal_notes: text,
  checkin_count: { kind: 'count', required: true },
  testimonial_collected: { kind: 'bool', required: true },

  retainer_price: { kind: 'money', required: true, billing: true, help: 'Monthly retainer in dollars' },
  ad_spend: { kind: 'money', required: true, help: 'Manual total ad spend in dollars, used when Meta has no figure' },
  daily_ad_spend: { kind: 'money', required: true, help: 'Daily ad budget in dollars' },
  start_date: { kind: 'date', required: true },
  date_launched: date,
  date_billed: date,
  rebilling_date: date,
  next_checkin: { kind: 'datetime' },

  contact_name: text,
  contact_email: { kind: 'text', readOnly: "it is the client's sign-in, so it is changed in the dashboard only" },
  contact_phone: text,
  address: text,
  ein: text,
  target_locations: text,
  website_url: url,
  contract_url: url,
  slack_url: url,
  ad_account_url: url,
  logo_url: url,

  ghl_location_id: text,
  ghl_pipeline_id: text,
  stage_leads: { kind: 'text', help: 'GoHighLevel stage id' },
  stage_contacted: { kind: 'text', help: 'GoHighLevel stage id' },
  stage_unqualified: { kind: 'text', help: 'GoHighLevel stage id' },
  stage_phone: { kind: 'text', help: 'GoHighLevel stage id (AV: booked phone call)' },
  stage_inhome: { kind: 'text', help: 'GoHighLevel stage id (AV: booked in-home; ALF: booked tour)' },
  meta_ad_account_id: text,
  ghl_api_key: { kind: 'text', secret: true },
  meta_access_token: { kind: 'text', secret: true },
};

// The client fields the API reports that it can never change.
export const CLIENT_READONLY_EXTRAS = ['id', 'slug', 'onboard_status', 'months_paid', 'churned_at', 'created_at', 'has_share_link'] as const;

export const CALL_SENTIMENTS = ['😊 Happy', '😐 Neutral', '😟 Concerned', '🔥 Excited', '⚠️ At Risk'] as const;

export const CALL_FIELDS: Specs = {
  call_date: { kind: 'date', required: true },
  fathom_summary: text,
  pain_points: text,
  goals: text,
  solutions_tried: text,
  issues_solutions: { kind: 'issueList', required: true, help: 'List of {"issue": "...", "solution": "..."}' },
  problems_addressed: text,
  next_step_actions: text,
  problems_resolved: text,
  wins: text,
  client_sentiment: { kind: 'choice', choices: CALL_SENTIMENTS },
  agency_action_items: text,
  client_action_items: text,
};

export const ISSUE_FIELDS: Specs = {
  date: { kind: 'date', required: true },
  issue: { kind: 'text', required: true },
  solution: text,
  status: { kind: 'choice', choices: ['open', 'resolved'], required: true },
};

export const QUOTE_FIELDS: Specs = {
  customer_name: { kind: 'text', required: true },
  value: { kind: 'money', required: true },
  profit_margin: { kind: 'number' },
  status: { kind: 'choice', choices: ['open', 'closed', 'lost'], required: true },
  notes: text,
  drive_url: url,
  quote_pdf_url: url,
};

export const MAX_TEXT = 20_000;

// What a secret looks like when read: never the value, only that there is one.
export function maskSecret(value: unknown): string | null {
  if (typeof value !== 'string' || !value) return null;
  return value.length >= 12 ? `••••${value.slice(-4)}` : '••••';
}

const isDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`))
  && new Date(`${s}T00:00:00Z`).toISOString().startsWith(s);

function isWebAddress(s: string): boolean {
  // a path on this site (an uploaded logo), but never "//elsewhere"
  if (s.startsWith('/') && !s.startsWith('//')) return true;
  try {
    const u = new URL(s);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

// One value against its rule → the value to store, or why not.
function checkValue(name: string, spec: FieldSpec, raw: unknown): { value: unknown } | { error: string } {
  // blank text means "no value", the same as null
  const v = raw === '' && spec.kind !== 'bool' ? null : raw;
  if (v === null) {
    return spec.required ? { error: `${name} can't be empty.` } : { value: null };
  }
  switch (spec.kind) {
    case 'text':
    case 'url': {
      if (typeof v !== 'string') return { error: `${name} must be text.` };
      if (v.length > MAX_TEXT) return { error: `${name} is longer than ${MAX_TEXT} characters.` };
      if (spec.secret && v.includes('•')) return { error: `${name} looks like the masked preview. Send the full new value, or leave the field out.` };
      if (spec.required && !v.trim()) return { error: `${name} can't be empty.` };
      if (spec.kind === 'url' && !isWebAddress(v.trim())) return { error: `${name} must be a web address starting with http:// or https://.` };
      // pasted keys, ids and addresses are tidied; free text is kept exactly as sent
      return { value: spec.kind === 'url' || spec.secret ? v.trim() : v };
    }
    case 'money':
      return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? { value: v } : { error: `${name} must be a number of dollars, 0 or more.` };
    case 'number':
      return typeof v === 'number' && Number.isFinite(v) ? { value: v } : { error: `${name} must be a number.` };
    case 'count':
      return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? { value: v } : { error: `${name} must be a whole number, 0 or more.` };
    case 'bool':
      return typeof v === 'boolean' ? { value: v ? 1 : 0 } : { error: `${name} must be true or false.` };
    case 'date':
      return typeof v === 'string' && isDate(v) ? { value: v } : { error: `${name} must be a date like 2026-12-31.` };
    case 'datetime':
      return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(v) && isDate(v.slice(0, 10))
        ? { value: v } : { error: `${name} must be a date and time like 2026-12-31T14:30.` };
    case 'choice':
      return typeof v === 'string' && spec.choices!.includes(v) ? { value: v } : { error: `${name} must be one of: ${spec.choices!.join(', ')}.` };
    case 'issueList': {
      const ok = Array.isArray(v) && v.length <= 100 && v.every((i) => i && typeof i === 'object'
        && typeof (i as { issue?: unknown }).issue === 'string' && typeof (i as { solution?: unknown }).solution === 'string'
        && (i as { issue: string }).issue.length <= MAX_TEXT && (i as { solution: string }).solution.length <= MAX_TEXT);
      return ok
        ? { value: JSON.stringify((v as { issue: string; solution: string }[]).map((i) => ({ issue: i.issue, solution: i.solution }))) }
        : { error: `${name} must be a list of {"issue": "...", "solution": "..."}.` };
    }
  }
}

export type PatchCheck = { ok: true; values: Record<string, unknown> } | { ok: false; errors: string[] };

// A whole edit, all or nothing: one bad field and nothing is saved, so an agent never half-applies.
export function checkPatch(body: unknown, specs: Specs, opts: { billing: boolean }): PatchCheck {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, errors: ['Send a JSON object of the fields to change.'] };
  const entries = Object.entries(body as Record<string, unknown>);
  if (entries.length === 0) return { ok: false, errors: ['Send at least one field to change.'] };
  const values: Record<string, unknown> = {};
  const errors: string[] = [];
  for (const [name, raw] of entries) {
    const spec = Object.hasOwn(specs, name) ? specs[name] : undefined;
    if (!spec) errors.push(`${name} is not a field that can be changed here.`);
    else if (spec.readOnly) errors.push(`${name} can't be changed through the API: ${spec.readOnly}.`);
    else if (spec.billing && !opts.billing) errors.push(`${name} needs billing access, which this key doesn't have.`);
    else {
      const r = checkValue(name, spec, raw);
      if ('error' in r) errors.push(r.error);
      else values[name] = r.value;
    }
  }
  return errors.length ? { ok: false, errors } : { ok: true, values };
}
