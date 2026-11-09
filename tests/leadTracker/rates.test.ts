import { describe, expect, it } from 'vitest';
import { RateLead, computeFunnel, isBelowTarget } from '@/lib/leadTracker/rates';
import { StageKey, pathOrder } from '@/lib/leadTracker/stages';

const NOW = '2026-10-10T18:00:00.000Z';
const PAST = '2026-10-01T18:00:00.000Z';
const FUTURE = '2026-10-20T18:00:00.000Z';

// A lead at `stage` that has never been anywhere further than that stage.
function lead(stage: StageKey | null, over: Partial<RateLead> = {}): RateLead {
  return { currentStage: stage, reachedOrder: pathOrder(stage) ?? 0, appointmentAt: null, ...over };
}

describe('computeFunnel', () => {
  it('returns null (n/a), never 0% or NaN, when there is nothing to divide by', () => {
    const f = computeFunnel([], NOW);
    for (const r of [f.contact, f.booking, f.show, f.close]) expect(r.pct).toBeNull();
    expect(f.total).toBe(0);

    // Leads exist but none were ever contacted → booking rate has no denominator.
    const g = computeFunnel([lead('new'), lead('new')], NOW);
    expect(g.contact).toMatchObject({ num: 0, den: 2, pct: 0 });
    expect(g.booking.pct).toBeNull();
    expect(g.show.pct).toBeNull();
    expect(g.close.pct).toBeNull();
  });

  it('computes each rate off the right denominator', () => {
    const leads = [
      lead('new'), lead('new'),
      lead('contacted'),
      lead('booked', { appointmentAt: FUTURE }),
      lead('showed'),
      lead('won'),
      lead('dead'),
    ];
    const f = computeFunnel(leads, NOW);
    expect(f.total).toBe(7);
    // contacted-or-further: contacted, booked, showed, won = 4 of 7
    expect(f.contact).toMatchObject({ num: 4, den: 7 });
    // booked-or-further: booked, showed, won = 3 of 4 contacted
    expect(f.booking).toMatchObject({ num: 3, den: 4 });
    // showed-or-further among booked: showed, won reached it; the booked one has a future appointment → excluded
    expect(f.show).toMatchObject({ num: 2, den: 2 });
    // won ÷ showed-or-further
    expect(f.close).toMatchObject({ num: 1, den: 2 });
  });

  it('a Dead lead counts for the furthest stage it reached before it died', () => {
    const died = lead('dead', { reachedOrder: 2 }); // reached Booked, then died
    const noPath = lead('dead', { reachedOrder: 0 }); // no recorded path → New
    const f = computeFunnel([died, noPath], NOW);
    expect(f.contact).toMatchObject({ num: 1, den: 2 });
    expect(f.booking).toMatchObject({ num: 1, den: 1 });
  });

  describe('show rate counts only appointments that are already in the past', () => {
    it('excludes a booked lead with a future appointment', () => {
      expect(computeFunnel([lead('booked', { appointmentAt: FUTURE })], NOW).show.pct).toBeNull();
    });

    it('counts a booked lead whose appointment has passed as an appointment that did not show', () => {
      const f = computeFunnel([lead('booked', { appointmentAt: PAST }), lead('showed')], NOW);
      expect(f.show).toMatchObject({ num: 1, den: 2, pct: 50 });
    });

    it('excludes a booked lead whose appointment time is unknown', () => {
      const f = computeFunnel([lead('booked', { appointmentAt: null }), lead('showed')], NOW);
      expect(f.show).toMatchObject({ num: 1, den: 1 });
    });

    it('counts a No-show without needing a date — it provably happened', () => {
      const f = computeFunnel([lead('no_show'), lead('showed')], NOW);
      expect(f.show).toMatchObject({ num: 1, den: 2 });
    });

    it('treats Didn\'t close as having shown up', () => {
      const f = computeFunnel([lead('didnt_close')], NOW);
      expect(f.show).toMatchObject({ num: 1, den: 1 });
    });

    // Real data: past appointments all still sitting in Booked because nobody moves a lead after
    // the call. That is missing updates, not a 0% show rate — it must not read as one (or raise
    // a "Low show rate" warning).
    it('is n/a, not 0%, when appointments have passed but no outcome is recorded for any of them', () => {
      const f = computeFunnel([lead('booked', { appointmentAt: PAST }), lead('booked', { appointmentAt: PAST }), lead('contacted')], NOW);
      expect(f.show).toEqual({ num: 0, den: 0, pct: null });
    });

    it('reads as a real rate the moment one outcome is recorded', () => {
      const f = computeFunnel([lead('booked', { appointmentAt: PAST }), lead('booked', { appointmentAt: PAST }), lead('no_show')], NOW);
      expect(f.show).toMatchObject({ num: 0, den: 3, pct: 0 });
      const g = computeFunnel([lead('booked', { appointmentAt: PAST }), lead('showed')], NOW);
      expect(g.show).toMatchObject({ num: 1, den: 2, pct: 50 });
    });
  });

  it('a lead being called but not yet responding is a lead, not a contact', () => {
    const f = computeFunnel([lead('new'), lead('attempting'), lead('attempting'), lead('contacted')], NOW);
    expect(f.total).toBe(4);
    expect(f.contact).toMatchObject({ num: 1, den: 4, pct: 25 });
  });

  it('leaves unmapped leads out of every rate (but still counts them in total)', () => {
    const f = computeFunnel([lead(null), lead(null), lead('contacted')], NOW);
    expect(f.total).toBe(3);
    expect(f.mapped).toBe(1);
    expect(f.contact).toMatchObject({ num: 1, den: 1 });
  });
});

describe('isBelowTarget', () => {
  it('is strictly below — exactly on target is not flagged', () => {
    expect(isBelowTarget({ num: 3, den: 10, pct: 30 }, 30)).toBe(false);
    expect(isBelowTarget({ num: 2, den: 10, pct: 20 }, 30)).toBe(true);
    expect(isBelowTarget({ num: 7, den: 10, pct: 70 }, 70)).toBe(false);
    expect(isBelowTarget({ num: 69, den: 100, pct: 69 }, 70)).toBe(true);
  });

  it('never flags a rate with no data', () => {
    expect(isBelowTarget({ num: 0, den: 0, pct: null }, 40)).toBe(false);
  });
});
