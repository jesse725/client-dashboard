// Values read from GoHighLevel are cleaned before they are stored. The tracker
// keeps a contact's NAME only — never a phone number or an email address — and
// GoHighLevel will happily use one as the "name" of a contact that has none.

export const UNNAMED_CONTACT = 'Unnamed contact';

const EMAIL_LIKE = /\S+@\S+\.\S+/;

function looksLikePhone(s: string): boolean {
  const digits = s.replace(/\D/g, '');
  // 7+ digits is a phone number in any reasonable format; real names have none.
  return digits.length >= 7;
}

export function sanitizeContactName(...candidates: (string | null | undefined)[]): string {
  for (const c of candidates) {
    if (typeof c !== 'string') continue;
    const s = c.replace(/\s+/g, ' ').trim();
    if (!s) continue;
    if (EMAIL_LIKE.test(s) || looksLikePhone(s)) continue;
    return s.slice(0, 120);
  }
  return UNNAMED_CONTACT;
}

// Lead source is free text from GHL ("Facebook form", "Website"…). Same rule:
// never persist something that is really an email/phone.
export function sanitizeSource(s: unknown): string | null {
  if (typeof s !== 'string') return null;
  const v = s.replace(/\s+/g, ' ').trim();
  if (!v || EMAIL_LIKE.test(v) || looksLikePhone(v)) return null;
  return v.slice(0, 80);
}

// Errors are stored and shown in the UI. Keep them short and never let an
// auth header or token that slipped into a message be persisted.
export function sanitizeError(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e ?? 'Unknown error');
  return raw
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/\bpit-[A-Za-z0-9-]+/gi, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

// Normalise any date-ish value to a canonical ISO-8601 UTC string so values
// from GHL and values the tracker generates compare correctly as text.
export function toIso(v: unknown): string | null {
  if (v === null || v === undefined || v === '') return null;
  const d = typeof v === 'number' ? new Date(v) : new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}
