import { describe, expect, it } from 'vitest';
import { csvCell, toCsv } from '@/lib/leadTracker/csv';
import { sanitizeContactName, sanitizeError, sanitizeSource, toIso, UNNAMED_CONTACT } from '@/lib/leadTracker/sanitize';
import { DEFAULT_SETTINGS, normalizeBaseUrl, normalizeStandards, validateSettingsPatch } from '@/lib/leadTracker/settings';
import { suggestByName, suggestStages } from '@/lib/leadTracker/suggest';
import { callPriorityRank, STAGE_KEYS } from '@/lib/leadTracker/stages';
import { mapLimit } from '@/lib/leadTracker/pool';

describe('csv', () => {
  it('neutralises formula-looking cells so a spreadsheet leaves them as text', () => {
    expect(csvCell('=HYPERLINK("http://evil")')).toBe(`"'=HYPERLINK(""http://evil"")"`);
    expect(csvCell('+1 555')).toBe("'+1 555");
    expect(csvCell('-cmd')).toBe("'-cmd");
    expect(csvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(csvCell('\tcmd')).toBe("'\tcmd");
    expect(csvCell('\rcmd')).toBe(`"'\rcmd"`);
  });

  it('leaves real numbers alone (a negative number is not a formula)', () => {
    expect(csvCell(-5)).toBe('-5');
    expect(csvCell(12.5)).toBe('12.5');
  });

  it('quotes commas, quotes and newlines; blanks null', () => {
    expect(csvCell('Smith, John')).toBe('"Smith, John"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('a\nb')).toBe('"a\nb"');
    expect(csvCell(null)).toBe('');
    expect(csvCell(true)).toBe('Yes');
  });

  it('writes CRLF rows', () => {
    expect(toCsv([['a', 'b'], [1, null]])).toBe('a,b\r\n1,\r\n');
  });
});

describe('sanitize', () => {
  it('never keeps an email or phone number as a contact name', () => {
    expect(sanitizeContactName('jane.doe@example.com')).toBe(UNNAMED_CONTACT);
    expect(sanitizeContactName('+1 (555) 123-4567')).toBe(UNNAMED_CONTACT);
    expect(sanitizeContactName('5551234567')).toBe(UNNAMED_CONTACT);
  });

  it('falls through to the next candidate', () => {
    expect(sanitizeContactName('', 'jane@example.com', 'Jane Doe')).toBe('Jane Doe');
    expect(sanitizeContactName(null, undefined)).toBe(UNNAMED_CONTACT);
  });

  it('keeps ordinary names, collapsing whitespace', () => {
    expect(sanitizeContactName('  Mary   Ann   O\'Neil ')).toBe("Mary Ann O'Neil");
    expect(sanitizeContactName('Unit 4B Condo')).toBe('Unit 4B Condo');
  });

  it('drops an email/phone used as a lead source', () => {
    expect(sanitizeSource('Facebook form')).toBe('Facebook form');
    expect(sanitizeSource('lead@example.com')).toBeNull();
    expect(sanitizeSource(undefined)).toBeNull();
  });

  it('redacts tokens from stored error text', () => {
    const e = sanitizeError(new Error('401 for Bearer pit-abc123-def and pit-zzz999'));
    expect(e).not.toMatch(/pit-abc/);
    expect(e).not.toMatch(/pit-zzz/);
  });

  it('normalises dates to ISO UTC, rejecting garbage', () => {
    expect(toIso('2026-10-10T12:00:00+02:00')).toBe('2026-10-10T10:00:00.000Z');
    expect(toIso('nope')).toBeNull();
    expect(toIso(null)).toBeNull();
  });
});

describe('settings validation', () => {
  it('accepts a valid patch and returns only what was sent', () => {
    const v = validateSettingsPatch({ leadsWaitingMinutes: 10, targetShowPct: 65.5 });
    expect(v).toEqual({ ok: true, value: { leadsWaitingMinutes: 10, targetShowPct: 65.5 } });
  });

  it('rejects unknown keys, out-of-range numbers and non-integers', () => {
    expect(validateSettingsPatch({ nope: 1 }).ok).toBe(false);
    expect(validateSettingsPatch({ leadsWaitingMinutes: 0 }).ok).toBe(false);
    expect(validateSettingsPatch({ noRecentLeadsDays: 2.5 }).ok).toBe(false);
    expect(validateSettingsPatch({ targetContactPct: 140 }).ok).toBe(false);
    expect(validateSettingsPatch('x').ok).toBe(false);
  });

  it('only accepts a plain https origin for the GHL app URL', () => {
    expect(normalizeBaseUrl('https://app.gohighlevel.com/')).toBe('https://app.gohighlevel.com');
    expect(normalizeBaseUrl('http://app.gohighlevel.com')).toBeNull();
    expect(normalizeBaseUrl('https://app.example.com/some/path')).toBeNull();
    expect(normalizeBaseUrl('https://user:pw@app.example.com')).toBeNull();
    expect(normalizeBaseUrl('javascript:alert(1)')).toBeNull();
    expect(validateSettingsPatch({ ghlAppBaseUrl: 'http://evil.test' }).ok).toBe(false);
  });

  it('rejects an invalid timezone', () => {
    expect(validateSettingsPatch({ timezone: 'Mars/Base' }).ok).toBe(false);
    expect(validateSettingsPatch({ timezone: 'America/New_York' }).ok).toBe(true);
  });

  it('validates standards: clocked units need a positive number, same_day does not', () => {
    expect(validateSettingsPatch({ standards: { new: { text: 'x', unit: 'minutes', value: 0 } } }).ok).toBe(false);
    expect(validateSettingsPatch({ standards: { new: { text: 'x', unit: 'minutes', value: 10 } } }).ok).toBe(true);
    expect(validateSettingsPatch({ standards: { no_show: { text: 'x', unit: 'same_day', value: 0 } } }).ok).toBe(true);
    expect(validateSettingsPatch({ standards: { bogus: { text: 'x', unit: 'none', value: 0 } } }).ok).toBe(false);
  });

  it('fills missing stages in stored standards from the defaults', () => {
    const s = normalizeStandards({ new: { text: 'Fast', unit: 'minutes', value: 2 } });
    expect(s.new.value).toBe(2);
    expect(s.won).toEqual(DEFAULT_SETTINGS.standards.won);
    expect(Object.keys(s)).toHaveLength(STAGE_KEYS.length);
  });
});

describe('stage suggestions', () => {
  // The 13-stage pipeline every real client shares.
  const template: [string, string | null][] = [
    ['New Lead (Hot)', 'new'],
    ['Dead leads (5+ calls no response)', 'dead'],
    ['Contacted (Responded)', 'contacted'],
    ['Discovery Call Booked', 'booked'],
    ['In Person Quote Scheduled', 'booked'],
    ['Quoted (Following Up)', 'showed'],
    ['Converted (Customer)', 'won'],
    ['Timelines Farout (Follow Up)', 'contacted'],
    ['No-Show (Call)', 'no_show'],
    ['Rescheduled In Home', 'rescheduled'],
    ['Long Term Nurture (No Response)', 'contacted'],
    ['Unqualified', 'dead'],
    ['Lost (Phone to In Person)', 'dead'],
  ];

  it.each(template)('suggests a stage for "%s"', (name, expected) => {
    expect(suggestByName(name)).toBe(expected);
  });

  it('maps other common names sensibly and returns null for the unrecognisable', () => {
    expect(suggestByName('Deposit Paid')).toBe('deposit_paid');
    expect(suggestByName('Closed Lost')).toBe('didnt_close');
    expect(suggestByName('Zebra')).toBeNull();
  });

  it('prefers the stage ids the client already confirmed at onboarding', () => {
    const out = suggestStages(
      [{ id: 'a', name: 'Zebra' }, { id: 'b', name: 'Contacted' }],
      { stage_leads: 'a', stage_phone: 'b' },
    );
    expect(out.get('a')).toBe('new'); // onboarding wins over "no idea"
    expect(out.get('b')).toBe('booked'); // onboarding wins over the name
  });
});

describe('call priority', () => {
  it('ranks New, Deposit paid, No-show, Rescheduled, Didn\'t close first, in that order', () => {
    const order = [...STAGE_KEYS].sort((a, b) => callPriorityRank(a) - callPriorityRank(b));
    expect(order.slice(0, 5)).toEqual(['new', 'deposit_paid', 'no_show', 'rescheduled', 'didnt_close']);
  });
});

describe('mapLimit', () => {
  it('keeps order and never exceeds the concurrency limit', async () => {
    let inFlight = 0, peak = 0;
    const out = await mapLimit([1, 2, 3, 4, 5, 6], 2, async (n) => {
      inFlight++; peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return n * 10;
    });
    expect(out).toEqual([10, 20, 30, 40, 50, 60]);
    expect(peak).toBeLessThanOrEqual(2);
  });
});
