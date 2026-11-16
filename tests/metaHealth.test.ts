import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Client } from '@/types';
import { checkLeadTracking, type MetaCheck } from '@/lib/metaHealth';
import { fetchAllOpportunitiesRaw } from '@/lib/ghl';

// The "do Meta's leads match the ones in GoHighLevel?" line on the Meta Health tab. Only the two
// outside calls are faked (the pipeline read and Meta's ad list); the date handling, the 30-day
// window and the wording are the real ones.

vi.mock('@/lib/ghl', async (orig) => ({ ...(await orig<typeof import('@/lib/ghl')>()), fetchAllOpportunitiesRaw: vi.fn() }));
vi.mock('@/lib/meta', async (orig) => ({ ...(await orig<typeof import('@/lib/meta')>()), fetchMetaAdLevelStats: vi.fn(async () => []) }));

// "Now" is Mon 2026-11-09, 10:00 in Los Angeles. The window is the 30 days before today's start:
// 2026-10-10 up to and including 2026-11-08.
const NOW = new Date('2026-11-09T18:00:00Z');

const client = {
  id: 1, name: 'Test AV', start_date: '2026-09-01',
  ghl_location_id: 'LOC', ghl_pipeline_id: 'PIPE', ghl_api_key: 'client-key',
  meta_access_token: 'EAAB' + 'x'.repeat(40), meta_ad_account_id: 'act_123',
} as unknown as Client;

type Daily = { date: string; leads: number };

function metaCheck(daily: Daily[], byType?: Record<string, number>): MetaCheck {
  const total = daily.reduce((t, d) => t + d.leads, 0);
  return {
    checkedAt: NOW.toISOString(), connected: true,
    account: { id: 'act_123', name: 'Test', statusCode: 1, status: 'Active', disableReason: 0, currency: 'USD', timezone: 'America/Los_Angeles' },
    token: { valid: true, neverExpires: true, expiresAt: null, daysLeft: null, type: 'SYSTEM_USER', scopes: null },
    delivery: { spend7d: 100, spend30d: 400, lastSpendDate: '2026-11-08' },
    metaLeads: { last7d: 0, last30d: total, byType, daily },
    leadTracking: null, issues: [],
  };
}

// One opportunity a day (at 11:00 Los Angeles time) on each of the given days.
const oppsOn = (days: string[], perDay = 1) =>
  days.flatMap((d, i) => Array.from({ length: perDay }, (_, k) => ({
    id: `o-${i}-${k}`, name: 'Lead', pipelineStageId: 's1', status: 'open',
    createdAt: new Date(`${d}T19:00:00Z`).toISOString(), attributions: [],
  })));

const DAYS = ['2026-10-14', '2026-10-17', '2026-10-20', '2026-10-23', '2026-10-26', '2026-10-29', '2026-11-01', '2026-11-04'];

async function run(opps: ReturnType<typeof oppsOn>, check: MetaCheck) {
  vi.mocked(fetchAllOpportunitiesRaw).mockResolvedValue(opps as never);
  await checkLeadTracking(client, 'agency-key', check);
  return check.issues;
}
const gap = (issues: { level: string; message: string }[]) => issues.find((i) => /Meta counted|lead counts line up|too few|modest gap/i.test(i.message));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('Meta counting about twice what reached GoHighLevel', () => {
  it('is a warning about double counting — not "leads are getting lost" — with the evidence behind it', async () => {
    const daily = DAYS.map((date) => ({ date, leads: 2 }));
    // As Meta really returns it: the Instant Form and website counts, plus GoHighLevel's own custom events.
    const check = metaCheck(daily, { lead: 16, 'onsite_conversion.lead_grouped': 8, 'offsite_conversion.fb_pixel_lead': 8, onsite_web_lead: 8, offsite_lead_add_20_s_calls: 8, offsite_search_add_meta_leads: 8 });
    const issue = gap(await run(oppsOn(DAYS), check))!;

    expect(issue.level).toBe('warn');
    expect(issue.message).toContain('Meta counted 16 leads in the last 30 days and GoHighLevel received 8');
    expect(issue.message).toContain('about double (2.0×)');
    expect(issue.message).not.toContain('getting lost');
    expect(issue.message).toContain('Meta\'s total is 8 Instant Form (on-Facebook) leads and 8 website Pixel / Conversions API leads.');
    expect(issue.message).toContain('Each of those lines up with GoHighLevel\'s 8, so the same people are counted twice');
    expect(issue.message).not.toContain('offsite_');
    expect(issue.message).toContain('On 8 of the 8 days');
    expect((issue as { fix?: string }).fix).toMatch(/Events Manager/);
    expect((issue as { fix?: string }).fix).toMatch(/leads really are being lost/);
    expect(check.issues.some((i) => i.level === 'error')).toBe(false);
  });

  it('files a late-evening lead under the day Meta does — in the ad account\'s own timezone', async () => {
    // 20:30 on the 20th in Los Angeles is already the 21st in UTC. Meta files it under the 20th, so
    // the day-by-day comparison must too — or a clean doubling would look like it never lines up.
    const late = (day: string, n: number) => ({ id: `late-${n}`, name: 'Lead', pipelineStageId: 's1', status: 'open', createdAt: `${day}T03:30:00Z`, attributions: [] });
    const opps = [late('2026-10-21', 1), late('2026-10-24', 2), late('2026-10-27', 3)]; // Los Angeles days: the 20th, 23rd, 26th
    const daily = [{ date: '2026-10-20', leads: 2 }, { date: '2026-10-23', leads: 2 }, { date: '2026-10-26', leads: 2 }];
    const issue = gap(await run(opps, metaCheck(daily)))!;
    expect(issue.level).toBe('warn');
    expect(issue.message).toContain('On 3 of the 3 days');
  });
});

describe('Meta counting far more than reached GoHighLevel', () => {
  it('is still an error: those leads really are going missing', async () => {
    const daily = DAYS.map((date) => ({ date, leads: 4 }));
    const issue = gap(await run(oppsOn(DAYS.slice(0, 3)), metaCheck(daily)))!;
    expect(issue.level).toBe('error');
    expect(issue.message).toContain('Meta counted 32 leads in the last 30 days but only 3 new leads reached GoHighLevel');
    expect(issue.message).toContain('getting lost on the way in');
  });

  it('says which source the gap is in when Meta breaks its total down', async () => {
    // Like a client whose Instant Form leads all arrive but whose website form is not wired to GoHighLevel.
    const daily = DAYS.map((date) => ({ date, leads: 4 }));
    const check = metaCheck(daily, { lead: 32, 'onsite_conversion.lead_grouped': 4, 'offsite_conversion.fb_pixel_lead': 28, onsite_web_lead: 28 });
    const issue = gap(await run(oppsOn(DAYS.slice(0, 3)), check))!;
    expect(issue.level).toBe('error');
    expect(issue.message).toContain('Meta\'s total is 4 Instant Form (on-Facebook) leads and 28 website Pixel / Conversions API leads, which shows which source the gap is in.');
    expect((issue as { fix?: string }).fix).toMatch(/website leads/);
  });
});

describe('Meta and GoHighLevel agreeing', () => {
  it('says the counts line up', async () => {
    const daily = DAYS.map((date) => ({ date, leads: 1 }));
    const issue = gap(await run(oppsOn(DAYS), metaCheck(daily)))!;
    expect(issue.level).toBe('ok');
    expect(issue.message).toContain('Lead counts line up: Meta 8, GoHighLevel 8');
  });
});
