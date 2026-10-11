import { describe, expect, it } from 'vitest';
import { computeCallbackDueAt } from '@/lib/leadTracker/due';
import { DEFAULT_STANDARDS } from '@/lib/leadTracker/settings';
import { isValidTimeZone, zonedParts, zonedWallToInstantMs } from '@/lib/leadTracker/tz';

const LA = 'America/Los_Angeles';
const due = (stage: Parameters<typeof computeCallbackDueAt>[0], at: string, tz = LA, standards = DEFAULT_STANDARDS) =>
  computeCallbackDueAt(stage, at, standards, tz);

describe('timezone helpers', () => {
  it('reads wall-clock parts in a zone', () => {
    // 2026-10-10T20:30Z is 1:30 pm PDT (UTC-7)
    expect(zonedParts(Date.parse('2026-10-10T20:30:00Z'), LA)).toMatchObject({ year: 2026, month: 10, day: 10, hour: 13, minute: 30 });
  });

  it('renders midnight as hour 0, not 24', () => {
    // 2026-10-11T07:00Z is midnight PDT
    expect(zonedParts(Date.parse('2026-10-11T07:00:00Z'), LA).hour).toBe(0);
  });

  it('converts wall-clock back to an instant, across a DST change', () => {
    expect(new Date(zonedWallToInstantMs({ year: 2026, month: 10, day: 30, hour: 15 }, LA)).toISOString()).toBe('2026-10-30T22:00:00.000Z'); // PDT
    expect(new Date(zonedWallToInstantMs({ year: 2026, month: 11, day: 3, hour: 15 }, LA)).toISOString()).toBe('2026-11-03T23:00:00.000Z'); // PST
  });

  it('validates zone names', () => {
    expect(isValidTimeZone('America/Los_Angeles')).toBe(true);
    expect(isValidTimeZone('Mars/Olympus_Mons')).toBe(false);
  });
});

describe('computeCallbackDueAt', () => {
  it('minutes: New is due 5 minutes after it entered the stage', () => {
    expect(due('new', '2026-10-10T12:00:00.000Z')).toBe('2026-10-10T12:05:00.000Z');
  });

  it('hours: Deposit paid is due 24 hours later', () => {
    expect(due('deposit_paid', '2026-10-10T12:00:00.000Z')).toBe('2026-10-11T12:00:00.000Z');
  });

  it('same day: due at the end of the local calendar day', () => {
    // 1:30 pm PDT on Oct 10 → 23:59:59.999 PDT = 06:59:59.999Z on Oct 11
    expect(due('no_show', '2026-10-10T20:30:00.000Z')).toBe('2026-10-11T06:59:59.999Z');
    // 8:00 pm PDT is still the same local day even though it is already Oct 11 in UTC
    expect(due('no_show', '2026-10-11T03:00:00.000Z')).toBe('2026-10-11T06:59:59.999Z');
  });

  it('same day: handles the 25-hour fall-back day and the spring-forward day', () => {
    // Nov 1 2026: clocks go back; the LA day ends at midnight PST = 08:00Z
    expect(due('no_show', '2026-11-01T15:00:00.000Z')).toBe('2026-11-02T07:59:59.999Z');
    // Mar 8 2026: clocks go forward; the LA day ends at midnight PDT = 07:00Z
    expect(due('no_show', '2026-03-08T20:00:00.000Z')).toBe('2026-03-09T06:59:59.999Z');
  });

  it('business days: skips the weekend, keeps the time of day', () => {
    // Friday Oct 9 3:00 pm PDT + 2 business days = Tuesday Oct 13 3:00 pm PDT
    expect(due('didnt_close', '2026-10-09T22:00:00.000Z')).toBe('2026-10-13T22:00:00.000Z');
  });

  it('business days: a weekend entry starts counting Monday morning', () => {
    // Saturday Oct 10 10:00 am PDT → Monday 00:00 + 2 = Wednesday Oct 14 00:00 PDT
    expect(due('didnt_close', '2026-10-10T17:00:00.000Z')).toBe('2026-10-14T07:00:00.000Z');
  });

  it('business days: keeps local time of day across the DST change', () => {
    // Friday Oct 30 3:00 pm PDT + 2 = Tuesday Nov 3 3:00 pm PST (UTC-8)
    expect(due('didnt_close', '2026-10-30T22:00:00.000Z')).toBe('2026-11-03T23:00:00.000Z');
  });

  it('has no clock for informational standards, unmapped leads, or bad dates', () => {
    expect(due('contacted', '2026-10-10T12:00:00.000Z')).toBeNull();
    expect(due('dead', '2026-10-10T12:00:00.000Z')).toBeNull();
    expect(due(null, '2026-10-10T12:00:00.000Z')).toBeNull();
    expect(due('new', 'not a date')).toBeNull();
  });

  it('respects an edited standard', () => {
    const custom = { ...DEFAULT_STANDARDS, new: { text: '10 minutes', unit: 'minutes' as const, value: 10 } };
    expect(due('new', '2026-10-10T12:00:00.000Z', LA, custom)).toBe('2026-10-10T12:10:00.000Z');
  });
});
