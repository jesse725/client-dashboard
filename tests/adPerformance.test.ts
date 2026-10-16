import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getClientAdPerformance } from '@/lib/adPerformance';
import type { Client } from '@/types';

// "Now" is Friday 2026-10-16, 11:00 in Los Angeles (PDT, UTC-7). The 7-day window
// is today plus the six days before it by Los Angeles calendar date, so it opens at
// 2026-10-10 00:00 PDT = 07:00Z; the 3-day window opens at 2026-10-14 00:00 PDT.
const NOW = Date.parse('2026-10-16T18:00:00Z');
const OPENS_7D = Date.parse('2026-10-10T07:00:00Z');
const OPENS_3D = Date.parse('2026-10-14T07:00:00Z');

// No Meta credentials: getClientAdPerformance then returns right after counting
// the leads, which is the part under test.
const client = {
  id: 1, name: 'Test AV', start_date: '2026-09-01',
  ghl_location_id: 'LOC', ghl_pipeline_id: 'PIPE', ghl_api_key: 'client-key',
  meta_access_token: null, meta_ad_account_id: null,
} as unknown as Client;

const opp = (n: number, createdMs: number) => ({
  id: `o${n}`, name: `Lead ${n}`, pipelineStageId: 's1', createdAt: new Date(createdMs).toISOString(),
});

type Reply = { status?: number; body?: unknown };
// Serves the given replies to successive opportunity searches, in order.
function serve(replies: Reply[]) {
  const urls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    urls.push(String(url));
    const r = replies[Math.min(urls.length - 1, replies.length - 1)];
    const status = r.status ?? 200;
    return new Response(JSON.stringify(r.body ?? {}), { status, headers: { 'content-type': 'application/json' } });
  }));
  return urls;
}

const leads7d = async () => (await getClientAdPerformance(client, 'agency-key')).recent.find((r) => r.days === 7)!.leads;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('getClientAdPerformance — leads in the last 7 days', () => {
  it('counts leads created in the last 7 Los Angeles calendar days, today included', async () => {
    serve([{ body: { opportunities: [
      opp(1, OPENS_7D - 1),                  // 23:59:59.999 on the 9th, LA time: just outside
      opp(2, OPENS_7D),                      // midnight on the 10th, LA time: the first moment inside
      opp(3, OPENS_3D),                      // also inside the 3-day window
      opp(4, NOW - 60_000),                  // a minute ago
      opp(5, Date.parse('2026-09-20T12:00:00Z')),
    ], meta: { total: 5 } } }]);

    const perf = await getClientAdPerformance(client, 'agency-key');
    expect(perf.leadsError).toBeNull();
    expect(perf.recent.map((r) => [r.days, r.leads])).toEqual([[3, 2], [7, 3]]);
  });

  it('reports a genuine zero as zero, with no error', async () => {
    serve([{ body: { opportunities: [], meta: { total: 0 } } }]);
    const perf = await getClientAdPerformance(client, 'agency-key');
    expect(perf.recent.find((r) => r.days === 7)!.leads).toBe(0);
    expect(perf.leadsError).toBeNull();
  });

  it('says so when the first request fails — that 0 is "unknown", not "no leads"', async () => {
    serve([{ status: 500, body: { message: 'boom' } }]);
    const perf = await getClientAdPerformance(client, 'agency-key');
    expect(perf.recent.find((r) => r.days === 7)!.leads).toBe(0);
    expect(perf.leadsError).toMatch(/500/);
  });

  it('says so when a later page fails: what was read is returned, but flagged as partial', async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => opp(i, NOW - (i + 1) * 60_000));
    serve([
      { body: { opportunities: page1, meta: { total: 230, startAfter: 123, startAfterId: 'o99' } } },
      { status: 429, body: { message: 'slow down' } },
    ]);
    const perf = await getClientAdPerformance(client, 'agency-key');
    expect(perf.recent.find((r) => r.days === 7)!.leads).toBe(100); // existing behaviour: keep what was read…
    expect(perf.leadsError).toMatch(/429/); //                        …but now the caller can tell it is short
  });

  it('says so when a full page comes back with nothing to fetch the next one with', async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => opp(i, NOW - (i + 1) * 60_000));
    serve([{ body: { opportunities: page1, meta: { total: 230 } } }]);
    const perf = await getClientAdPerformance(client, 'agency-key');
    expect(perf.leadsError).toMatch(/next one/i);
  });

  it('follows every page when they all arrive, and reports no error', async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => opp(i, NOW - (i + 1) * 60_000));
    const page2 = Array.from({ length: 30 }, (_, i) => opp(100 + i, NOW - (i + 200) * 60_000));
    const urls = serve([
      { body: { opportunities: page1, meta: { total: 130, startAfter: 123, startAfterId: 'o99' } } },
      { body: { opportunities: page2, meta: { total: 130 } } },
    ]);
    expect(await leads7d()).toBe(130);
    expect(urls).toHaveLength(2);
    expect(urls[1]).toContain('startAfter=123');
    expect((await getClientAdPerformance(client, 'agency-key')).leadsError).toBeNull();
  });

  it('never calls GoHighLevel for a client with no pipeline, and reports nothing to explain', async () => {
    const urls = serve([{ body: { opportunities: [] } }]);
    const bare = { ...client, ghl_pipeline_id: null } as unknown as Client;
    const perf = await getClientAdPerformance(bare, 'agency-key');
    expect(urls).toHaveLength(0);
    // The caller (the overview route) treats this client as unknown because getLiveClientStats
    // reports "no pipeline connected" as ghl_error; there is no second reason to give here.
    expect(perf.leadsError).toBeNull();
  });
});
