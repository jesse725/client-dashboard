import { describe, expect, it } from 'vitest';
import { leadTypesFromActions } from '@/lib/meta';
import { addLeadTypes, assessDoubling, countByDay, describeDoubling, describeLeadParts, localDay } from '@/lib/metaLeadGap';

// Meta Health compares the leads Meta says it delivered with the leads that reached
// GoHighLevel. For most clients Meta says about twice as many; these are the pieces that tell
// "every lead reported twice" apart from "leads going missing".

describe('leadTypesFromActions', () => {
  it('keeps every action type that says lead, and nothing else', () => {
    expect(leadTypesFromActions([
      { action_type: 'link_click', value: '90' },
      { action_type: 'lead', value: '36' },
      { action_type: 'offsite_conversion.fb_pixel_lead', value: '18' },
      { action_type: 'onsite_conversion.lead_grouped', value: '18' },
      { action_type: 'landing_page_view', value: '70' },
    ])).toEqual({ lead: 36, 'offsite_conversion.fb_pixel_lead': 18, 'onsite_conversion.lead_grouped': 18 });
  });

  it('copes with no actions, zeros and junk values', () => {
    expect(leadTypesFromActions(undefined)).toEqual({});
    expect(leadTypesFromActions([{ action_type: 'lead', value: '0' }, { action_type: 'lead_x', value: 'abc' }])).toEqual({});
  });

  it('adds up across days', () => {
    expect(addLeadTypes([{ lead: 2, a_lead: 1 }, undefined, { lead: 3 }])).toEqual({ lead: 5, a_lead: 1 });
  });
});

describe('describeLeadParts', () => {
  it('names the parts, biggest first, and leaves out the total', () => {
    expect(describeLeadParts({ lead: 40, 'offsite_conversion.fb_pixel_lead': 18, 'onsite_conversion.lead_grouped': 22 }))
      .toBe('22 Instant Form (on-Facebook) leads and 18 website Pixel / Conversions API leads');
  });

  it('is null when Meta reported only the total', () => {
    expect(describeLeadParts({ lead: 12 })).toBeNull();
    expect(describeLeadParts(undefined)).toBeNull();
  });

  it('shows the raw name of a type it has no label for', () => {
    expect(describeLeadParts({ lead: 5, onsite_web_lead: 5 })).toBe('5 "onsite_web_lead" events');
  });
});

describe('localDay / countByDay', () => {
  // 03:30Z on 2 Nov 2026 is 19:30 on 1 Nov in Los Angeles (PST, the clocks went back that morning).
  const LATE = '2026-11-02T03:30:00Z';

  it('puts a late-evening lead on its own calendar day rather than the UTC one', () => {
    expect(localDay(LATE, 'America/Los_Angeles')).toBe('2026-11-01');
    expect(localDay(LATE, 'UTC')).toBe('2026-11-02');
  });

  it('uses UTC for a zone name the runtime does not know, and null for a non-date', () => {
    expect(localDay(LATE, 'Not/AZone')).toBe('2026-11-02');
    expect(localDay('not a date', 'UTC')).toBeNull();
  });

  it('counts leads per local day', () => {
    const days = countByDay([LATE, '2026-11-01T18:00:00Z', '2026-11-02T20:00:00Z', 'junk'], 'America/Los_Angeles');
    expect(Object.fromEntries(days)).toEqual({ '2026-11-01': 2, '2026-11-02': 1 });
  });
});

describe('assessDoubling', () => {
  const ghlByDay = new Map([['2026-10-20', 2], ['2026-10-21', 1], ['2026-10-22', 3]]);

  it('calls exactly twice as many doubled, and counts the days it held on', () => {
    const metaDaily = [{ date: '2026-10-20', leads: 4 }, { date: '2026-10-21', leads: 2 }, { date: '2026-10-22', leads: 6 }, { date: '2026-10-23', leads: 0 }];
    expect(assessDoubling(12, 6, metaDaily, ghlByDay)).toEqual({ doubled: true, ratio: 2, comparedDays: 3, doubleDays: 3 });
  });

  it('still calls about-twice doubled when single days do not line up (Meta credits a lead to a different day)', () => {
    const shifted = [{ date: '2026-10-20', leads: 1 }, { date: '2026-10-21', leads: 5 }, { date: '2026-10-22', leads: 6 }];
    const a = assessDoubling(38, 20, shifted, ghlByDay);
    expect(a).toMatchObject({ doubled: true, doubleDays: 1, comparedDays: 3 });
    expect(a.ratio).toBeCloseTo(1.9);
  });

  it('does not call a gap doubled when it is nowhere near twice', () => {
    expect(assessDoubling(27, 7, undefined, new Map()).doubled).toBe(false); // 3.9×
    expect(assessDoubling(10, 7, undefined, new Map()).doubled).toBe(false); // 1.4×
  });

  it('needs at least three leads to judge, and has no ratio when GoHighLevel received none', () => {
    expect(assessDoubling(6, 2, undefined, new Map()).doubled).toBe(false);
    expect(assessDoubling(10, 0, undefined, new Map())).toEqual({ doubled: false, ratio: null, comparedDays: 0, doubleDays: 0 });
  });

  it('works without daily counts — a check saved before they were kept', () => {
    expect(assessDoubling(20, 10, undefined, ghlByDay)).toEqual({ doubled: true, ratio: 2, comparedDays: 0, doubleDays: 0 });
  });
});

describe('describeDoubling', () => {
  it('states the numbers, what the total is made of, and the days it held', () => {
    const text = describeDoubling({ doubled: true, ratio: 2, comparedDays: 9, doubleDays: 7 }, 36, 18, { lead: 36, 'offsite_conversion.fb_pixel_lead': 36 });
    expect(text).toContain('Meta counted 36 leads in the last 30 days and GoHighLevel received 18');
    expect(text).toContain('about double (2.0×)');
    expect(text).toContain('not that leads are going missing');
    expect(text).toContain('36 website Pixel / Conversions API leads');
    expect(text).toContain('On 7 of the 9 days');
  });

  it('leaves out what it cannot support', () => {
    const text = describeDoubling({ doubled: true, ratio: 1.9, comparedDays: 2, doubleDays: 1 }, 38, 20);
    expect(text).not.toContain('made up of');
    expect(text).not.toContain('On 1 of');
  });
});
