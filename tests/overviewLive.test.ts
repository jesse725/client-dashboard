import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb } from '@/lib/db';
import { liveForClients, overviewLiveIdle, resetOverviewLiveForTests, type OverviewClient } from '@/lib/overviewLive';
import { DAY, FakeGhl, FakeOpp, STAGES, T0, addClient, clientRow } from './leadTracker/harness';

// The live figures on the Client Success page: kept per client, served at once, and
// refreshed behind the response when they have gone out of date. All "upstream"
// traffic is a fake HighLevel/Meta, so the tests count calls and control timing.

const MIN = 60_000;
const calls: string[] = [];
let g: FakeGhl;
let gate: Promise<void> | null = null; // while set, every upstream call waits for it

const searches = () => calls.filter((u) => u.includes('/opportunities/search')).length;
const pipelineCalls = () => calls.filter((u) => u.includes('/opportunities/pipelines')).length;
const metaCalls = () => calls.filter((u) => u.includes('graph.facebook.com')).length;

function blockUpstream() {
  let release!: () => void;
  gate = new Promise<void>((r) => { release = r; });
  return () => { gate = null; release(); };
}

const loadClients = () => getDb().prepare(
  `SELECT c.*, CAST((julianday('now') - julianday(c.start_date)) AS INTEGER) AS days_as_client FROM clients c ORDER BY c.id`,
).all() as OverviewClient[];

const oppsFor = (id: number, n: number, over: Partial<FakeOpp> = {}): FakeOpp[] =>
  Array.from({ length: n }, (_, k) => ({ id: `o-${id}-${k}`, stage: STAGES[k % STAGES.length].id, created: T0 - (k + 1) * 3_600_000, name: `Lead ${k}`, ...over }));

// A client with `n` leads in HighLevel (and, optionally, a Meta ad account).
function seed(name: string, n: number, opts: { meta?: boolean; status?: string } = {}) {
  const id = addClient({ name, clientStatus: opts.status ?? 'Active', stages: { leads: 's-new', contacted: 's-contacted', phone: 's-booked', inhome: 's-showed' } });
  const { loc, pipe } = clientRow(id);
  g.setPipeline(loc, pipe, STAGES);
  g.setOpps(loc, pipe, oppsFor(id, n));
  if (opts.meta) {
    getDb().prepare('UPDATE clients SET meta_access_token = ?, meta_ad_account_id = ?, start_date = ? WHERE id = ?')
      .run('EAAB' + 'x'.repeat(40), `act_${100000 + id}`, '2026-06-01', id);
  }
  return { id, loc, pipe };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  const db = getDb();
  db.exec('DELETE FROM overview_live_cache; DELETE FROM meta_cache; DELETE FROM clients;');
  resetOverviewLiveForTests();
  calls.length = 0;
  gate = null;
  g = new FakeGhl();
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    if (gate) await gate;
    if (url.includes('leadconnectorhq.com')) return g.deps.fetch(url, init ?? {});
    const body = url.includes('level=ad')
      ? { data: [{ ad_id: 'ad1', ad_name: 'Ad One', spend: '500', impressions: '9000', clicks: '200' }], paging: {} }
      : { data: [{ spend: '1234.56', impressions: '50000', clicks: '900', ctr: '1.8', cpc: '1.4', reach: '40000', frequency: '1.2' }] };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }));
});

afterEach(async () => {
  await overviewLiveIdle();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('computing a client\'s figures', () => {
  it('reads each pipeline once, however many of the figures need it', async () => {
    seed('Alpha', 250); //  3 pages
    seed('Bravo', 40); //   1 page
    seed('Charlie', 120); // 2 pages
    await liveForClients(loadClients(), '');
    expect(searches()).toBe(6); // it used to be 12: the list was paged through once for the counts and again for the leads
    expect(pipelineCalls()).toBe(3);
  });

  it('works out the same figures the page has always shown', async () => {
    // 10 leads: 3 new, 2 contacted, 2 booked, 2 quoted, 1 converted
    const { id, loc, pipe } = seed('Alpha', 0);
    const stages = ['s-new', 's-new', 's-new', 's-contacted', 's-contacted', 's-booked', 's-booked', 's-showed', 's-showed', 's-won'];
    g.setOpps(loc, pipe, stages.map((stage, k) => ({ id: `o${k}`, stage, created: T0 - (k + 1) * DAY, name: `Lead ${k}` })));
    getDb().prepare('UPDATE clients SET cached_leads = 3, cached_inhome = 0 WHERE id = ?').run(id);

    const r = (await liveForClients(loadClients(), '')).get(id)!;
    expect(r.refreshing).toBe(false);
    expect(r.parts).toMatchObject({
      cached_leads: 10,
      cached_inhome: 3, // quoted ×2 + converted ×1
      contact_pct: 70, //  (2 contacted + 5 who reached a call) / 10
      appointments: 5,
      shows: 5,
      show_pct: 100,
      no_show: 0,
      ghl_error: null,
      recent_leads_7d: 6, // created 1..6 days ago; the one from exactly 7 days ago is just before the window opens
      spend_source: 'estimate',
    });
    // …and the saved counts the rest of the app falls back to are brought up to date
    expect(getDb().prepare('SELECT cached_leads, cached_inhome FROM clients WHERE id = ?').get(id)).toEqual({ cached_leads: 10, cached_inhome: 3 });
  });

  it('uses Meta for the spend when the client has an ad account', async () => {
    const { id } = seed('Alpha', 20, { meta: true });
    const p = (await liveForClients(loadClients(), '')).get(id)!.parts;
    expect(p).toMatchObject({ spend_source: 'meta', total_ad_spend: 1234.56, meta_connected: true, meta_error: null });
    expect(metaCalls()).toBe(4); // lifetime spend, per-ad, and the 3- and 7-day windows
  });

  it('shows the failure and an unknown 7-day count — never a count made from a partial read', async () => {
    const { id, loc } = seed('Alpha', 250);
    getDb().prepare('UPDATE clients SET cached_leads = 77 WHERE id = ?').run(id);
    g.failures.push({ match: new RegExp(`opportunities/search.*location_id=${loc}`), status: 500 });
    const p = (await liveForClients(loadClients(), '')).get(id)!.parts;
    expect(p.ghl_error).toMatch(/500/);
    expect(p.cached_leads).toBe(77); // the last saved count, flagged by the error
    expect(p.recent_leads_7d).toBeNull();
    expect(p.contact_pct).toBeNull();
  });
});

describe('keeping the figures', () => {
  it('serves a fresh answer without calling anyone', async () => {
    const { id } = seed('Alpha', 120, { meta: true });
    const first = (await liveForClients(loadClients(), '')).get(id)!;
    calls.length = 0;
    vi.setSystemTime(T0 + MIN); // a minute on: still fresh

    const second = (await liveForClients(loadClients(), '')).get(id)!;
    expect(calls).toEqual([]);
    expect(second.parts).toEqual(first.parts);
    expect(second.asOf).toBe(first.asOf);
    expect(second.refreshing).toBe(false);
  });

  it('keeps them across a restart', async () => {
    const { id } = seed('Alpha', 120);
    await liveForClients(loadClients(), '');
    calls.length = 0;
    resetOverviewLiveForTests(); // everything held in memory is gone; the database row is not
    const r = (await liveForClients(loadClients(), '')).get(id)!;
    expect(calls).toEqual([]);
    expect(r.parts.cached_leads).toBe(120);
  });

  it('shows an out-of-date answer at once and refreshes it behind the response', async () => {
    const { id, loc, pipe } = seed('Alpha', 120);
    const first = (await liveForClients(loadClients(), '')).get(id)!;
    calls.length = 0;

    // Five minutes later, 30 more leads have come in — and HighLevel is slow to answer.
    vi.setSystemTime(T0 + 5 * MIN);
    g.setOpps(loc, pipe, oppsFor(id, 150, { created: T0 + 4 * MIN }));
    const release = blockUpstream();

    const stale = (await liveForClients(loadClients(), '')).get(id)!; // does NOT wait for HighLevel
    expect(stale.parts.cached_leads).toBe(120);
    expect(stale.asOf).toBe(first.asOf);
    expect(stale.refreshing).toBe(true);

    release();
    await overviewLiveIdle();
    const fresh = (await liveForClients(loadClients(), '')).get(id)!;
    expect(fresh.parts.cached_leads).toBe(150);
    expect(fresh.asOf).toBe(T0 + 5 * MIN);
    expect(fresh.refreshing).toBe(false);
  });

  it('does not start the same refresh again on every poll while one is running', async () => {
    const { id } = seed('Alpha', 120);
    await liveForClients(loadClients(), '');
    vi.setSystemTime(T0 + 5 * MIN);
    calls.length = 0;
    const release = blockUpstream();

    const a = (await liveForClients(loadClients(), '')).get(id)!;
    const b = (await liveForClients(loadClients(), '')).get(id)!;
    const c = (await liveForClients(loadClients(), '')).get(id)!;
    expect([a.refreshing, b.refreshing, c.refreshing]).toEqual([true, true, true]);

    release();
    await overviewLiveIdle();
    expect(searches()).toBe(2); // one pass through the 120 leads (2 pages) — not three
  });

  it('queues a big refresh once: polling while clients wait their turn does not queue them again', async () => {
    // More out-of-date clients than the six that are refreshed at a time.
    const ids = Array.from({ length: 9 }, (_, i) => seed(`Client ${i + 1}`, 30).id);
    await liveForClients(loadClients(), '');
    vi.setSystemTime(T0 + 5 * MIN);
    calls.length = 0;
    const release = blockUpstream();

    for (let poll = 0; poll < 4; poll++) {
      const m = await liveForClients(loadClients(), '');
      expect(ids.every((id) => m.get(id)!.refreshing)).toBe(true); // the page keeps polling until they land
    }

    release();
    await overviewLiveIdle();
    expect(searches()).toBe(9); // each client's leads read once — not once per poll
  });

  it('does not retry on every poll a refresh whose result could not be kept', async () => {
    const { id } = seed('Alpha', 120);
    await liveForClients(loadClients(), '');
    vi.setSystemTime(T0 + 5 * MIN);
    // From here on the kept row can't be written (a full disk, a locked file…).
    getDb().exec(`CREATE TRIGGER no_overview_writes BEFORE UPDATE ON overview_live_cache BEGIN SELECT RAISE(ABORT, 'disk full'); END;`);
    try {
      calls.length = 0;
      await liveForClients(loadClients(), '');
      await overviewLiveIdle();
      const afterFirst = searches();
      expect(afterFirst).toBe(2); // one refresh was tried

      vi.setSystemTime(T0 + 5 * MIN + 5_000); // five seconds on: the answer is still out of date…
      const again = (await liveForClients(loadClients(), '')).get(id)!;
      await overviewLiveIdle();
      expect(again.refreshing).toBe(false); //      …but one was only just tried, so it isn't hammered
      expect(searches()).toBe(afterFirst);

      vi.setSystemTime(T0 + 5 * MIN + 20_000); // after a quiet spell it tries again
      await liveForClients(loadClients(), '');
      await overviewLiveIdle();
      expect(searches()).toBe(afterFirst + 2);
    } finally {
      getDb().exec('DROP TRIGGER no_overview_writes');
    }
  });

  it('waits for a client it has nothing kept for', async () => {
    const { id } = seed('Alpha', 120);
    const release = blockUpstream();
    let done = false;
    const pending = liveForClients(loadClients(), '').then((m) => { done = true; return m; });
    await new Promise((r) => setTimeout(r, 20));
    expect(done).toBe(false);
    release();
    expect((await pending).get(id)!.parts.cached_leads).toBe(120);
  });

  it('shares one computation between requests that arrive together', async () => {
    seed('Alpha', 250);
    const [a, b] = await Promise.all([liveForClients(loadClients(), ''), liveForClients(loadClients(), '')]);
    expect(searches()).toBe(3);
    expect([...a.values()][0].parts).toEqual([...b.values()][0].parts);
  });

  it('recomputes before answering when the client\'s connection was edited — the old answer is not shown', async () => {
    const { id, loc } = seed('Alpha', 120);
    const before = (await liveForClients(loadClients(), '')).get(id)!;
    expect(before.parts.cached_leads).toBe(120);

    // The pipeline is repointed at one with 30 leads.
    g.setPipeline(loc, 'pipe-new', STAGES);
    g.setOpps(loc, 'pipe-new', oppsFor(id, 30));
    getDb().prepare('UPDATE clients SET ghl_pipeline_id = ? WHERE id = ?').run('pipe-new', id);
    calls.length = 0;

    const after = (await liveForClients(loadClients(), '')).get(id)!;
    expect(after.parts.cached_leads).toBe(30);
    expect(after.refreshing).toBe(false);
    expect(searches()).toBe(1);
  });

  it('recomputes before answering when the API key changed', async () => {
    const { id } = seed('Alpha', 120);
    await liveForClients(loadClients(), '');
    getDb().prepare('UPDATE clients SET ghl_api_key = ? WHERE id = ?').run('pit-a-different-key', id);
    calls.length = 0;
    await liveForClients(loadClients(), '');
    expect(searches()).toBe(2);
  });

  it('?refresh=1 computes everything now, whatever is kept', async () => {
    const { id } = seed('Alpha', 120);
    await liveForClients(loadClients(), '');
    calls.length = 0;
    const r = (await liveForClients(loadClients(), '', { refresh: true })).get(id)!;
    expect(searches()).toBe(2);
    expect(r.refreshing).toBe(false);
  });

  it('retries an answer that carries an error sooner than a good one', async () => {
    const good = seed('Good AV', 120);
    const bad = seed('Bad AV', 120);
    g.failures.push({ match: new RegExp(`opportunities/search.*location_id=${bad.loc}`), status: 500, times: 1 });
    await liveForClients(loadClients(), '');
    calls.length = 0;

    vi.setSystemTime(T0 + 30_000); // past the error window (20 s), well inside the normal one (2 min)
    const m = await liveForClients(loadClients(), '');
    expect(m.get(good.id)!.refreshing).toBe(false);
    expect(m.get(bad.id)!.parts.ghl_error).toMatch(/500/); // still shown at once…
    expect(m.get(bad.id)!.refreshing).toBe(true); //          …while it is tried again
    await overviewLiveIdle();
    expect((await liveForClients(loadClients(), '')).get(bad.id)!.parts.ghl_error).toBeNull(); // the failure was a one-off
    expect(searches()).toBe(2); // only the failing client was asked again
  });

  it('does not keep churned clients current — their numbers barely move', async () => {
    const { id } = seed('Gone AV', 120, { status: 'Churned' });
    await liveForClients(loadClients(), '');
    calls.length = 0;
    vi.setSystemTime(T0 + 60 * MIN);
    const r = (await liveForClients(loadClients(), '')).get(id)!;
    expect(calls).toEqual([]);
    expect(r.refreshing).toBe(false);
  });

  it('does not show figures from more than a day ago — it waits for real ones', async () => {
    const { id, loc, pipe } = seed('Alpha', 120);
    await liveForClients(loadClients(), '');
    g.setOpps(loc, pipe, oppsFor(id, 140));
    vi.setSystemTime(T0 + 25 * 60 * MIN);
    const r = (await liveForClients(loadClients(), '')).get(id)!;
    expect(r.parts.cached_leads).toBe(140);
    expect(r.refreshing).toBe(false);
  });

  it('ignores a kept row it cannot read', async () => {
    const { id } = seed('Alpha', 120);
    await liveForClients(loadClients(), '');
    getDb().prepare('UPDATE overview_live_cache SET payload = ? WHERE client_id = ?').run('{not json', id);
    calls.length = 0;
    const r = (await liveForClients(loadClients(), '')).get(id)!;
    expect(r.parts.cached_leads).toBe(120);
    expect(searches()).toBe(2);
  });

  it('keeps no API key or token — only a hash of the connection details', async () => {
    seed('Alpha', 20, { meta: true });
    await liveForClients(loadClients(), 'agency-secret-key');
    const dump = JSON.stringify(getDb().prepare('SELECT * FROM overview_live_cache').all());
    expect(dump).not.toContain('pit-test-key');
    expect(dump).not.toContain('agency-secret-key');
    expect(dump).not.toContain('EAAB');
  });
});
