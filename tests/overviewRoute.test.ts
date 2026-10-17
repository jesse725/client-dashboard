import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb } from '@/lib/db';
import { overviewLiveIdle, resetOverviewLiveForTests } from '@/lib/overviewLive';
import { FakeGhl, STAGES, T0, addClient, clientRow } from './leadTracker/harness';

// GET /api/admin/overview — who may call it, what leaves the server, and the shape
// of a row. (How the live figures are computed and kept is tests/overviewLive.test.ts.)

let currentSession: unknown = null;
vi.mock('next-auth', () => ({ getServerSession: vi.fn(async () => currentSession) }));

const calls: string[] = [];
let g: FakeGhl;

const ADMIN = { user: { role: 'admin', email: 'someone.else@example.com' } };
const OWNER = { user: { role: 'admin', email: 'jesse@merovamedia.com' } };

async function get(qs = '') {
  const { GET } = await import('@/app/api/admin/overview/route');
  return GET(new Request(`http://localhost/api/admin/overview${qs}`));
}

beforeEach(() => {
  const db = getDb();
  db.exec('DELETE FROM overview_live_cache; DELETE FROM meta_cache; DELETE FROM clients;');
  resetOverviewLiveForTests();
  calls.length = 0;
  currentSession = ADMIN;
  g = new FakeGhl();
  g.nowMs = T0;
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    if (url.includes('graph.facebook.com')) {
      const body = url.includes('level=ad')
        ? { data: [{ ad_id: 'ad1', ad_name: 'Ad One', spend: '500', impressions: '9000', clicks: '200' }], paging: {} }
        : { data: [{ spend: '1234.56', impressions: '50000', clicks: '900', ctr: '1.8', cpc: '1.4', reach: '40000', frequency: '1.2' }] };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return g.deps.fetch(url, init ?? {});
  }));

  const id = addClient({ name: 'Alpha AV', apiKey: 'pit-secret-key', stages: { leads: 's-new', contacted: 's-contacted', phone: 's-booked', inhome: 's-showed' } });
  const { loc, pipe } = clientRow(id);
  g.setPipeline(loc, pipe, STAGES);
  g.setOpps(loc, pipe, [{ id: 'o1', stage: 's-new', created: Date.now() - 3_600_000, name: 'Lead' }]);
  db.prepare('UPDATE clients SET retainer_price = 3000, meta_access_token = ?, meta_ad_account_id = ? WHERE id = ?').run('EAAB' + 'y'.repeat(40), 'act_123456', id);
});

describe('GET /api/admin/overview', () => {
  it('refuses anyone who is not an admin, without calling HighLevel or Meta', async () => {
    for (const session of [null, { user: { role: 'client', clientId: '1' } }, { user: { role: 'employee', employeeId: '1' } }]) {
      currentSession = session;
      const res = await get();
      expect(res.status).toBe(401);
    }
    expect(calls).toEqual([]);
  });

  it('never sends a client\'s GoHighLevel key or Meta token to the browser', async () => {
    const res = await get();
    const text = await res.text();
    expect(text).not.toContain('pit-secret-key');
    expect(text).not.toContain('EAAB');
    const [row] = JSON.parse(text);
    expect(row).not.toHaveProperty('ghl_api_key');
    expect(row).not.toHaveProperty('meta_access_token');
    expect(row).toMatchObject({ has_ghl_key: true, has_meta_credentials: true });
  });

  it('hides retainer figures from every admin but the owner', async () => {
    const [masked] = await (await get()).json();
    expect(masked.retainer_price).toBeNull();
    expect(masked.total_payments_received).toBeNull();

    currentSession = OWNER;
    const [shown] = await (await get()).json();
    expect(shown.retainer_price).toBe(3000);
  });

  it('returns the live figures with when they are from, and whether newer ones are coming', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get('Server-Timing')).toMatch(/^total;dur=\d+$/);
    const [row] = await res.json();
    expect(row).toMatchObject({
      name: 'Alpha AV',
      cached_leads: 1,
      recent_leads_7d: 1,
      ghl_error: null,
      meta_error: null,
      spend_source: 'meta',
      total_ad_spend: 1234.56,
      live_refreshing: false,
    });
    expect(typeof row.live_as_of).toBe('number');
    expect(row.live_age_ms).toBeGreaterThanOrEqual(0);
    expect(row.live_age_ms).toBeLessThan(60_000); // just computed
  });

  it('answers from what is kept the second time — the page does not wait on HighLevel again', async () => {
    await get();
    await overviewLiveIdle();
    calls.length = 0;
    const res = await get();
    expect(res.status).toBe(200);
    expect(calls).toEqual([]);
  });

  it('?refresh=1 asks again', async () => {
    await get();
    calls.length = 0;
    await get('?refresh=1');
    expect(calls.some((u) => u.includes('/opportunities/search'))).toBe(true);
  });

  it('lists clients still being onboarded as absent, and shows the rest', async () => {
    addClient({ name: 'Pending AV', onboardStatus: 'pending' });
    const rows = await (await get()).json();
    expect(rows.map((r: { name: string }) => r.name)).toEqual(['Alpha AV']);
  });
});
