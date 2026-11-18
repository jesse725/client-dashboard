// Canonical lead stages for the Lead Tracker. Pure and dependency-free so both
// server code and client components can import it.
//
// Stored values are the snake_case keys; labels are display only. The list
// has grown with the agency's process — "attempting" was added when every
// client's pipeline gained Attempt 1 / 2 / 3 stages between a lead arriving and
// the lead responding — which is why the database does not constrain the stage
// column to a fixed list (it is validated here, in code).

export const STAGE_KEYS = [
  'new', 'attempting', 'contacted', 'booked', 'rescheduled', 'no_show',
  'showed', 'deposit_paid', 'won', 'didnt_close', 'dead',
] as const;

export type StageKey = (typeof STAGE_KEYS)[number];

export const STAGE_LABELS: Record<StageKey, string> = {
  new: 'New',
  attempting: 'Attempting',
  contacted: 'Contacted',
  booked: 'Booked',
  rescheduled: 'Rescheduled',
  no_show: 'No-show',
  showed: 'Showed',
  deposit_paid: 'Deposit paid',
  won: 'Won',
  didnt_close: "Didn't close",
  dead: 'Dead',
};

export const UNMAPPED_LABEL = 'Unmapped';

// The ALF side of Client Success (assisted living / memory care) says "tour" where AV says
// appointment: the same eleven stages, named for a facility's funnel. Display only — the stored
// stage keys are the same on both sides.
const ALF_LABEL_OVERRIDES: Partial<Record<StageKey, string>> = {
  booked: 'Tour booked',
  rescheduled: 'Tour rescheduled',
  no_show: 'Tour no-show',
  showed: 'Toured',
  deposit_paid: 'Deposit',
  won: 'Moved in',
  didnt_close: "Toured, didn't move in",
};
export const ALF_STAGE_LABELS: Record<StageKey, string> = { ...STAGE_LABELS, ...ALF_LABEL_OVERRIDES };

// Compact headers for the overview's per-stage count columns.
export const STAGE_SHORT: Record<StageKey, string> = {
  new: 'New', attempting: 'Attempt', contacted: 'Cont.', booked: 'Booked', rescheduled: 'Resch.', no_show: 'No-show',
  showed: 'Showed', deposit_paid: 'Deposit', won: 'Won', didnt_close: 'No close', dead: 'Dead',
};

export const ALF_STAGE_SHORT: Record<StageKey, string> = {
  ...STAGE_SHORT, booked: 'Tour', no_show: 'No-show', showed: 'Toured', deposit_paid: 'Deposit', won: 'Moved in', didnt_close: 'No move-in',
};

// The labels for a side of Client Success ('alf', or anything else for AV).
export function stageLabelsFor(side?: string | null): Record<StageKey, string> {
  return side === 'alf' ? ALF_STAGE_LABELS : STAGE_LABELS;
}
export function stageShortFor(side?: string | null): Record<StageKey, string> {
  return side === 'alf' ? ALF_STAGE_SHORT : STAGE_SHORT;
}

// Same palette the rest of the dashboard already uses (see app/admin/tracker/page.tsx).
export const STAGE_COLORS: Record<StageKey, string> = {
  new: '#38bdf8',
  attempting: '#e879f9',
  contacted: '#6c63ff',
  booked: '#a78bfa',
  rescheduled: '#f59e0b',
  no_show: '#ef4444',
  showed: '#0ea5e9',
  deposit_paid: '#0d9488',
  won: '#22c55e',
  didnt_close: '#f97316',
  dead: '#64748b',
};

export const UNMAPPED_COLOR = '#8b8fa8';

// Funnel position of each stage ON the path to a sale. New and Attempting are
// the same rung — Attempting is the lead being called but not yet responding,
// so it must not count as "contacted" (the Contact % elsewhere on Client Success
// counts only leads that responded). Booked, Rescheduled and No-show are the
// same rung (an appointment exists); Showed and Didn't close are the same rung
// (they showed up). Dead is deliberately absent — it is off the path, so a Dead
// lead is judged by the furthest path stage it ever reached, not by being Dead.
export const PATH_ORDER: Readonly<Partial<Record<StageKey, number>>> = {
  new: 0,
  attempting: 0,
  contacted: 1,
  booked: 2,
  rescheduled: 2,
  no_show: 2,
  showed: 3,
  didnt_close: 3,
  deposit_paid: 4,
  won: 5,
};

export function pathOrder(stage: StageKey | null | undefined): number | null {
  if (!stage) return null;
  const v = PATH_ORDER[stage];
  return v === undefined ? null : v;
}

export function isStageKey(v: unknown): v is StageKey {
  return typeof v === 'string' && (STAGE_KEYS as readonly string[]).includes(v);
}

// "Needs a call" ordering: these stages first, in this order; any other stage
// that has been given a call-back clock follows in canonical order.
export const CALL_PRIORITY: readonly StageKey[] = ['new', 'deposit_paid', 'no_show', 'rescheduled', 'didnt_close'];

export function callPriorityRank(stage: StageKey): number {
  const i = CALL_PRIORITY.indexOf(stage);
  if (i >= 0) return i;
  return CALL_PRIORITY.length + STAGE_KEYS.indexOf(stage);
}
