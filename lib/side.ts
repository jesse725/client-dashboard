// The two sides of Client Success.
//
// Every client belongs to exactly one:
//   AV  — audio/video integrators. Their booked appointment is the in-home estimate.
//   ALF — assisted living and memory care facilities. Their booked appointment is the
//         tour, which takes the place of the in-home estimate.
//
// Everything else about a client is the same on both sides (GoHighLevel pipeline, Meta
// ad account, Lead Tracker, Meta Health, per-client dashboard). A client's side is the
// `vertical` column on `clients`; existing clients are all AV.
//
// Pure and dependency-free: server code and client components both import it.

export type Side = 'av' | 'alf';

export const SIDES: readonly Side[] = ['av', 'alf'];

export const SIDE_LABEL: Record<Side, string> = { av: 'AV', alf: 'ALF' };

export const SIDE_NAME: Record<Side, string> = { av: 'AV integrators', alf: 'Assisted living & memory care' };

// Where each side's Client Success lives.
export const SIDE_PATH: Record<Side, string> = { av: '/admin/tracker', alf: '/admin/tracker/alf' };

export function isSide(v: unknown): v is Side {
  return v === 'av' || v === 'alf';
}

// A client row's side. Anything that isn't exactly 'alf' — a row from before the column
// existed, a test fixture without one — is AV, which is what every client was until now.
export function sideOf(client: { vertical?: string | null } | null | undefined): Side {
  return client?.vertical === 'alf' ? 'alf' : 'av';
}

// A ?side= query value. null when it is missing or not one of the two sides, so a caller
// can tell "no filter" from "a side".
export function parseSide(raw: string | null | undefined): Side | null {
  return isSide(raw) ? raw : null;
}

// ── Finding a facility's tour stage ─────────────────────────────────────────
// A stage that says no tour happened ("No Tour", "Never toured", "Tour cancelled") must not be
// taken for one just because it contains the word.
export const NO_TOUR = /\b(no[\s-]?tours?|never toured|did(n'?t| not) tour|tour(s)? (declined|cancel+ed)|cancel+ed tour)\b/;

const TOUR_BOOKING = /(book|schedul|\bset\b|appoint).*tour|tour.*(book|schedul|\bset\b|appoint)/;
// Stages that come AFTER the booking ("Tour Completed", "Tour No-Show", "Post-Tour Follow-Up"…)
const TOUR_AFTER = /complet|done|held|no[\s-]?show|resched|declin|cancel|follow|post|moved|deposit/;

// Which of a pipeline's stages is "tour booked" — the one a facility's lead sits in once a tour
// is on the calendar. Looks for a name that says so ("Tour Booked", "Schedule Tour"), else the
// first "Tour…" stage that isn't an after-the-tour one. null when it can't tell (the admin
// picks one). Used when a client is set up, where AV looks for its in-home stage instead.
export function detectTourStage(stages: readonly { id: string; name: string }[]): string | null {
  const named = stages.filter((s) => {
    const n = s.name.toLowerCase();
    return n.includes('tour') && !NO_TOUR.test(n);
  });
  const booking = named.find((s) => TOUR_BOOKING.test(s.name.toLowerCase()));
  if (booking) return booking.id;
  return named.find((s) => !TOUR_AFTER.test(s.name.toLowerCase()))?.id ?? null;
}

// What each side calls things. AV's words are exactly what the dashboard has always said.
export interface SideWords {
  // The booked appointment: a column header, and a count in a sentence.
  appointments: string;
  // Of those, how many actually happened (a booked appointment counts as having happened
  // unless the lead sits in a stage that says it didn't).
  shows: string;
  // Ad spend per booked appointment (AV) / per completed tour (ALF).
  costPer: string;
  costPerHint: string;
  showsHint: string;
  // The funnel bars on a client's own dashboard and the stage names in setup.
  booked: string;
  bookedStage: string;
  costPerBooked: string;
}

export const WORDS: Record<Side, SideWords> = {
  av: {
    appointments: 'Appointments',
    shows: 'Shows',
    costPer: 'Cost/Appointment',
    costPerHint: 'Ad spend ÷ booked appointments',
    showsHint: 'Every booked appointment counts as a show unless the lead sits in a No-Show stage.',
    booked: 'In-Home Booked',
    bookedStage: 'Booked In-Home',
    costPerBooked: 'Cost / In-Home',
  },
  alf: {
    appointments: 'Tours Booked',
    shows: 'Tours Completed',
    costPer: 'Cost/Tour',
    costPerHint: 'Ad spend ÷ completed tours',
    showsHint: 'A booked tour counts as completed unless its lead sits in a No-Show or Rescheduled stage.',
    booked: 'Tour Booked',
    bookedStage: 'Booked Tour',
    costPerBooked: 'Cost / Tour',
  },
};
