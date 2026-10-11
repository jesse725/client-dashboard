// The ONE place a lead's derived fields are computed. Sync, mapping edits and
// settings edits all call deriveLead(), so the stored columns can never drift
// from what a fresh derivation would say (there is an invariant test for that).
//
// Pure: takes the lead's raw facts, the stage mapping and "now", returns values.

import { computeCallbackDueAt } from './due';
import { Standard } from './settings';
import { StageKey, pathOrder } from './stages';

export interface DeriveInput {
  ghlStageId: string | null;
  // GHL's own lastStageChangeAt (ISO), when it sent one.
  ghlStageChangedAt: string | null;
  createdAt: string;
  // What was stored before this derivation (absent on first sight).
  prev: { currentStage: StageKey | null; stageChangedAt: string } | null;
  // Canonical stages of the lead's recorded history, oldest → newest, already
  // resolved through the CURRENT mapping (null = unmapped at that point).
  history: (StageKey | null)[];
  // false when re-deriving from stored facts (a mapping edit), as opposed to
  // having just watched the lead move: with no GHL timestamp to go on, the old
  // clock is kept rather than restarted at "now".
  moveObserved?: boolean;
}

export interface DeriveContext {
  // GHL stage id → confirmed canonical stage (absent / null = unmapped).
  mapping: ReadonlyMap<string, StageKey | null>;
  standards: Record<StageKey, Standard>;
  timezone: string;
  nowIso: string;
}

export interface DerivedLead {
  currentStage: StageKey | null;
  stageChangedAt: string;
  reachedOrder: number;
  callbackDueAt: string | null;
  // The lead's canonical stage differs from what was stored (including the
  // very first mapped sighting) — i.e. an event should be written.
  canonicalChanged: boolean;
}

const SKEW_MS = 5 * 60_000;

// A GHL timestamp is only trusted when it is a real date, not from the future
// (beyond clock skew) and not before the lead existed.
function saneStageChangeMs(input: DeriveInput, nowMs: number): number | null {
  if (!input.ghlStageChangedAt) return null;
  const t = Date.parse(input.ghlStageChangedAt);
  if (Number.isNaN(t)) return null;
  const created = Date.parse(input.createdAt);
  const lo = Number.isNaN(created) ? -Infinity : created;
  return Math.min(Math.max(t, lo), nowMs + SKEW_MS);
}

export function deriveLead(input: DeriveInput, ctx: DeriveContext): DerivedLead {
  const nowMs = Date.parse(ctx.nowIso);
  const currentStage: StageKey | null = input.ghlStageId ? (ctx.mapping.get(input.ghlStageId) ?? null) : null;

  const prevStage = input.prev ? input.prev.currentStage : null;
  const canonicalChanged = currentStage !== null && currentStage !== prevStage;

  const ghlMs = saneStageChangeMs(input, nowMs);
  let stageChangedAt: string;
  if (currentStage === null) {
    // Unmapped: there is no canonical stage to protect, so just follow GHL.
    stageChangedAt = ghlMs !== null ? new Date(ghlMs).toISOString() : (input.prev?.stageChangedAt ?? input.createdAt);
  } else if (canonicalChanged) {
    if (ghlMs !== null) stageChangedAt = new Date(ghlMs).toISOString();
    // No timestamp from GHL: a first sighting is best dated from creation; an
    // observed move is dated from when we noticed it.
    else if (!input.prev) stageChangedAt = input.createdAt;
    else stageChangedAt = input.moveObserved === false ? input.prev.stageChangedAt : ctx.nowIso;
  } else {
    stageChangedAt = input.prev?.stageChangedAt ?? input.createdAt;
  }

  let reachedOrder = 0;
  for (const s of input.history) {
    const o = pathOrder(s);
    if (o !== null && o > reachedOrder) reachedOrder = o;
  }
  const cur = pathOrder(currentStage);
  if (cur !== null && cur > reachedOrder) reachedOrder = cur;

  return {
    currentStage,
    stageChangedAt,
    reachedOrder,
    callbackDueAt: computeCallbackDueAt(currentStage, stageChangedAt, ctx.standards, ctx.timezone),
    canonicalChanged,
  };
}
