import { describe, expect, it } from 'vitest';
import { DeriveContext, DeriveInput, deriveLead } from '@/lib/leadTracker/derive';
import { DEFAULT_STANDARDS } from '@/lib/leadTracker/settings';
import { StageKey } from '@/lib/leadTracker/stages';

const NOW = '2026-10-10T18:00:00.000Z';

function ctx(map: Record<string, StageKey | null>): DeriveContext {
  return { mapping: new Map(Object.entries(map)), standards: DEFAULT_STANDARDS, timezone: 'America/Los_Angeles', nowIso: NOW };
}

const base: DeriveInput = {
  ghlStageId: 's-new',
  ghlStageChangedAt: '2026-10-10T17:00:00.000Z',
  createdAt: '2026-10-10T16:00:00.000Z',
  prev: null,
  history: [],
};

describe('deriveLead', () => {
  const mapping = { 's-new': 'new', 's-contacted': 'contacted', 's-contacted-b': 'contacted', 's-booked': 'booked', 's-dead': 'dead', 's-unmapped': null } as Record<string, StageKey | null>;

  it('first sighting of a mapped lead is a canonical change dated from GHL', () => {
    const d = deriveLead(base, ctx(mapping));
    expect(d).toMatchObject({ currentStage: 'new', canonicalChanged: true, stageChangedAt: '2026-10-10T17:00:00.000Z', reachedOrder: 0 });
    expect(d.callbackDueAt).toBe('2026-10-10T17:05:00.000Z');
  });

  it('an unmapped stage yields no canonical stage, no change, and no due date', () => {
    const d = deriveLead({ ...base, ghlStageId: 's-unmapped' }, ctx(mapping));
    expect(d).toMatchObject({ currentStage: null, canonicalChanged: false, callbackDueAt: null });
  });

  it('a raw move between two stages that mean the same thing is NOT a change and keeps the clock', () => {
    const d = deriveLead(
      { ...base, ghlStageId: 's-contacted-b', ghlStageChangedAt: '2026-10-10T17:30:00.000Z',
        prev: { currentStage: 'contacted', stageChangedAt: '2026-10-09T10:00:00.000Z' }, history: ['contacted'] },
      ctx(mapping),
    );
    expect(d.canonicalChanged).toBe(false);
    expect(d.stageChangedAt).toBe('2026-10-09T10:00:00.000Z');
  });

  it('a real move restarts the clock', () => {
    const d = deriveLead(
      { ...base, ghlStageId: 's-booked', ghlStageChangedAt: '2026-10-10T17:30:00.000Z',
        prev: { currentStage: 'contacted', stageChangedAt: '2026-10-09T10:00:00.000Z' }, history: ['contacted', 'booked'] },
      ctx(mapping),
    );
    expect(d).toMatchObject({ currentStage: 'booked', canonicalChanged: true, stageChangedAt: '2026-10-10T17:30:00.000Z', reachedOrder: 2 });
  });

  it('dates an observed move from detection when GHL gave no timestamp, a first sighting from creation', () => {
    const moved = deriveLead(
      { ...base, ghlStageId: 's-booked', ghlStageChangedAt: null, prev: { currentStage: 'contacted', stageChangedAt: '2026-10-09T10:00:00.000Z' } },
      ctx(mapping),
    );
    expect(moved.stageChangedAt).toBe(NOW);
    const first = deriveLead({ ...base, ghlStageChangedAt: null }, ctx(mapping));
    expect(first.stageChangedAt).toBe(base.createdAt);
  });

  it('does not trust GHL timestamps from the future or from before the lead existed', () => {
    const future = deriveLead({ ...base, ghlStageChangedAt: '2026-10-12T00:00:00.000Z' }, ctx(mapping));
    expect(Date.parse(future.stageChangedAt)).toBeLessThanOrEqual(Date.parse(NOW) + 5 * 60_000);
    const past = deriveLead({ ...base, ghlStageChangedAt: '2025-01-01T00:00:00.000Z' }, ctx(mapping));
    expect(past.stageChangedAt).toBe(base.createdAt);
  });

  it('a Dead lead keeps the furthest path stage it reached; with no history it defaults to New', () => {
    const withPath = deriveLead(
      { ...base, ghlStageId: 's-dead', prev: { currentStage: 'booked', stageChangedAt: '2026-10-09T10:00:00.000Z' }, history: ['contacted', 'booked', 'dead'] },
      ctx(mapping),
    );
    expect(withPath).toMatchObject({ currentStage: 'dead', reachedOrder: 2 });
    const noPath = deriveLead({ ...base, ghlStageId: 's-dead', history: ['dead'] }, ctx(mapping));
    expect(noPath.reachedOrder).toBe(0);
  });

  it('reached order comes only from the history it is given, so a corrected mapping can lower it', () => {
    // History was once resolved as ['showed'] (reached 3); after the mapping is
    // corrected the same raw moves resolve to ['booked'] → reached 2.
    const before = deriveLead({ ...base, ghlStageId: 's-booked', history: ['showed'] }, ctx(mapping));
    const after = deriveLead({ ...base, ghlStageId: 's-booked', history: ['booked'] }, ctx(mapping));
    expect(before.reachedOrder).toBe(3);
    expect(after.reachedOrder).toBe(2);
  });

  describe('Attempting', () => {
    const attempts = { ...mapping, 's-a1': 'attempting', 's-a2': 'attempting' } as Record<string, StageKey | null>;

    it('has no call clock and does not count as contacted', () => {
      const d = deriveLead({ ...base, ghlStageId: 's-a1', prev: { currentStage: 'new', stageChangedAt: base.createdAt }, history: ['new'] }, ctx(attempts));
      expect(d).toMatchObject({ currentStage: 'attempting', canonicalChanged: true, callbackDueAt: null, reachedOrder: 0 });
    });

    it('moving between attempts is not a stage change; moving on to Contacted is', () => {
      const between = deriveLead(
        { ...base, ghlStageId: 's-a2', prev: { currentStage: 'attempting', stageChangedAt: '2026-10-10T16:30:00.000Z' }, history: ['new', 'attempting'] },
        ctx(attempts),
      );
      expect(between.canonicalChanged).toBe(false);
      expect(between.stageChangedAt).toBe('2026-10-10T16:30:00.000Z');

      const onward = deriveLead(
        { ...base, ghlStageId: 's-contacted', prev: { currentStage: 'attempting', stageChangedAt: '2026-10-10T16:30:00.000Z' }, history: ['new', 'attempting'] },
        ctx(attempts),
      );
      expect(onward).toMatchObject({ currentStage: 'contacted', canonicalChanged: true, reachedOrder: 1 });
    });

    it('gets a clock once the agency configures one', () => {
      const withClock = { ...ctx(attempts), standards: { ...DEFAULT_STANDARDS, attempting: { text: 'Retry within 4 hours', unit: 'hours' as const, value: 4 } } };
      // entered the attempt stage at 17:00 (lead created 16:00) → due 4 hours later
      const d = deriveLead({ ...base, ghlStageId: 's-a1', ghlStageChangedAt: '2026-10-10T17:00:00.000Z', prev: null, history: [] }, withClock);
      expect(d.callbackDueAt).toBe('2026-10-10T21:00:00.000Z');
    });
  });
});
