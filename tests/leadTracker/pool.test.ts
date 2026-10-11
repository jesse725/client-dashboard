import { beforeEach, describe, expect, it } from 'vitest';
import { getDb } from '@/lib/db';
import { actorFromSession } from '@/lib/leadTracker/access';
import * as repo from '@/lib/leadTracker/repo';
import { resetRuntimeForTests } from '@/lib/leadTracker/state';
import { StageKey } from '@/lib/leadTracker/stages';
import { exportLeadsCsv, getLeadDetail, getOverview, listLeadsPage, parseLeadsParams } from '@/lib/leadTracker/store';
import { syncClient } from '@/lib/leadTracker/sync';
import { DAY, FakeGhl, FakeOpp, FakeStage, MIN, T0, addClient, isoAt, resetTrackerData } from './harness';

const HOUR = 60 * MIN;
const admin = actorFromSession(
  { user: { role: 'admin', id: '1', email: 'admin@example.com' } },
  { adminUserExists: () => true, employeeIsActive: () => true },
)!;

const STAGES: FakeStage[] = [
  { id: 's-new', name: 'New Lead', position: 0 },
  { id: 's-contacted', name: 'Contacted', position: 1 },
  { id: 's-booked', name: 'Booked', position: 2 },
  { id: 's-showed', name: 'Showed', position: 3 },
  { id: 's-deposit', name: 'Deposit', position: 4 },
  { id: 's-noshow', name: 'No Show', position: 5 },
  { id: 's-resched', name: 'Rescheduled', position: 6 },
  { id: 's-didnt', name: "Didn't close", position: 7 },
  { id: 's-dead', name: 'Dead', position: 8 },
  { id: 's-mystery', name: 'Mystery stage', position: 9 }, // left unmapped on purpose
];

const MAP: Record<string, StageKey> = {
  's-new': 'new', 's-contacted': 'contacted', 's-booked': 'booked', 's-showed': 'showed', 's-deposit': 'deposit_paid',
  's-noshow': 'no_show', 's-resched': 'rescheduled', 's-didnt': 'didnt_close', 's-dead': 'dead',
};

let g: FakeGhl;

beforeEach(() => {
  resetTrackerData();
  getDb().exec('DELETE FROM clients');
  resetRuntimeForTests();
  g = new FakeGhl();
  g.nowMs = T0;
});

async function seed(opps: FakeOpp[], name = 'Pool Client') {
  const loc = `L-${Math.random().toString(36).slice(2, 6)}`;
  const pipe = `P-${Math.random().toString(36).slice(2, 6)}`;
  const id = addClient({ name, locationId: loc, pipelineId: pipe });
  g.setPipeline(loc, pipe, STAGES);
  g.setOpps(loc, pipe, opps);
  repo.ensureClientState(id);
  repo.upsertStages(id, STAGES, new Map());
  repo.setMapping(id, Object.entries(MAP).map(([ghlStageId, canonicalStage]) => ({ ghlStageId, canonicalStage })), 'test', isoAt(T0));
  await syncClient(id, { trigger: 'timer', deps: g.deps });
  return id;
}

const opp = (id: string, stage: string, changedAgoMs: number, over: Partial<FakeOpp> = {}): FakeOpp => ({
  id, stage, created: T0 - 20 * DAY, changed: T0 - changedAgoMs, contactName: `Lead ${id}`, ...over,
});

const names = (rows: { contactName: string }[]) => rows.map((r) => r.contactName.replace('Lead ', ''));

describe('"Needs a call"', () => {
  async function scenario() {
    return seed([
      opp('N1-new-2h', 's-new', 2 * HOUR),
      opp('N2-new-10h', 's-new', 10 * HOUR),
      opp('N3-new-2min', 's-new', 2 * MIN), // inside its 5-minute standard
      opp('D1-deposit-30h', 's-deposit', 30 * HOUR),
      opp('D2-deposit-5h', 's-deposit', 5 * HOUR), // inside 24h
      opp('NS1-noshow-36h', 's-noshow', 36 * HOUR), // yesterday's day is over
      opp('NS2-noshow-1min', 's-noshow', MIN), // still today
      opp('R1-resched-2d', 's-resched', 2 * DAY),
      opp('X1-didnt-5d', 's-didnt', 5 * DAY), // 2 business days long gone
      opp('X2-didnt-1d', 's-didnt', 1 * DAY), // Friday → due Tuesday
      opp('C1-contacted-10d', 's-contacted', 10 * DAY), // no clock
      opp('W1-showed-10d', 's-showed', 10 * DAY), // no clock (Results missing flag covers it)
      opp('S1-new-5h-WON', 's-new', 5 * HOUR, { status: 'won' }), // past due, but not open any more
      opp('U1-unmapped-5h', 's-mystery', 5 * HOUR), // no stage meaning → no standard
    ]);
  }

  it('lists only leads past their standard, in priority order, oldest first within a stage', async () => {
    await scenario();
    const page = listLeadsPage(admin, { tab: 'needs_call' }, T0);
    expect(names(page.rows)).toEqual([
      'N2-new-10h', 'N1-new-2h', // New, oldest first
      'D1-deposit-30h', //          Deposit paid
      'NS1-noshow-36h', //          No-show
      'R1-resched-2d', //           Rescheduled
      'X1-didnt-5d', //             Didn't close
    ]);
    expect(page.total).toBe(6);
    expect(page.rows.every((r) => r.overdue)).toBe(true);
  });

  it('reports how far past the standard each one is', async () => {
    await scenario();
    const rows = listLeadsPage(admin, { tab: 'needs_call' }, T0).rows;
    const n2 = rows.find((r) => r.contactName.includes('N2'))!;
    // changed 10h ago + 5 min standard → overdue by 9h55m
    expect(n2.overdueMinutes).toBe(10 * 60 - 5);
  });

  it('is judged as of the last sync, so a stale mirror does not invent overdue leads', async () => {
    await scenario();
    // The same data, looked at a day later with NO new sync: ages are measured at
    // the last sync (T0), so nothing newly becomes overdue.
    const later = listLeadsPage(admin, { tab: 'needs_call' }, T0 + DAY);
    expect(later.total).toBe(6);
  });

  it('shows up in the overview as waiting leads, but only when open', async () => {
    await scenario();
    const row = getOverview(admin, 30, T0).clients[0];
    // N1, N2 (open, in New past 5 min) — N3 is fresh, S1 is won so isn't waiting on anyone
    expect(row.waitingCount).toBe(2);
    expect(row.resultsMissingCount).toBe(1); // W1
    expect(row.flags.map((f) => f.key)).toEqual(expect.arrayContaining(['leads_waiting', 'results_missing', 'needs_mapping']));
  });
});

describe('filters', () => {
  async function many() {
    const opps: FakeOpp[] = [];
    for (let i = 0; i < 30; i++) {
      opps.push({
        id: `o${String(i).padStart(2, '0')}`,
        stage: i % 3 === 0 ? 's-new' : i % 3 === 1 ? 's-contacted' : 's-booked',
        created: T0 - 5 * DAY, // identical timestamps on purpose
        changed: T0 - 5 * DAY,
        contactName: i === 7 ? '100% Percent_Person' : i === 8 ? 'Plain Person' : `Person ${String(i).padStart(2, '0')}`,
        source: i % 5 === 0 ? null : i % 2 === 0 ? 'Website' : 'Facebook form',
      });
    }
    return seed(opps, 'Filter Client');
  }

  it('pages through identical timestamps without repeating or dropping a lead', async () => {
    await many();
    const seen = new Set<number>();
    let page = 1;
    for (;;) {
      const r = listLeadsPage(admin, { page, pageSize: 7, sort: 'created', dir: 'desc' }, T0);
      for (const row of r.rows) {
        expect(seen.has(row.id), `lead ${row.id} repeated on page ${page}`).toBe(false);
        seen.add(row.id);
      }
      if (page >= Math.ceil(r.total / r.pageSize)) break;
      page++;
    }
    expect(seen.size).toBe(30);
  });

  it('breaks ties by id in the sort direction, so a page boundary can never reshuffle equal rows', async () => {
    await many();
    const ids = (dir: 'asc' | 'desc') => listLeadsPage(admin, { sort: 'created', dir, pageSize: 30 }, T0).rows.map((r) => r.id);
    const desc = ids('desc');
    const asc = ids('asc');
    // Every lead has the same created time, so ONLY the tie-break orders them.
    expect(desc).toEqual([...desc].sort((a, b) => b - a));
    expect(asc).toEqual([...asc].sort((a, b) => a - b));
  });

  it('clamps a page past the end and caps the page size', async () => {
    await many();
    expect(listLeadsPage(admin, { page: 99, pageSize: 10 }, T0).page).toBe(3);
    expect(parseLeadsParams(new URLSearchParams('pageSize=5000')).pageSize).toBe(100);
  });

  it('filters by stage, source and the "no source" bucket', async () => {
    await many();
    expect(listLeadsPage(admin, { stage: 'new' }, T0).total).toBe(10);
    expect(listLeadsPage(admin, { source: 'Website' }, T0).rows.every((r) => r.source === 'Website')).toBe(true);
    const none = listLeadsPage(admin, { source: '__none__' }, T0);
    expect(none.total).toBe(6);
    expect(none.rows.every((r) => r.source === null)).toBe(true);
  });

  it('searches names literally — a % or _ is not a wildcard', async () => {
    await many();
    expect(names(listLeadsPage(admin, { q: '100%' }, T0).rows)).toEqual(['100% Percent_Person']);
    expect(listLeadsPage(admin, { q: '%' }, T0).total).toBe(1);
    expect(listLeadsPage(admin, { q: 'Percent_' }, T0).total).toBe(1);
    expect(listLeadsPage(admin, { q: 'PLAIN' }, T0).total).toBe(1); // case-insensitive
    expect(listLeadsPage(admin, { q: '_' }, T0).total).toBe(1);
  });

  it('filters by a created-date range in the configured timezone, both ends inclusive', async () => {
    const id = addClient({ name: 'Dates', locationId: 'Ld', pipelineId: 'Pd' });
    g.setPipeline('Ld', 'Pd', STAGES);
    // 2026-10-05 23:30 PDT and 2026-10-06 00:30 PDT are different LA days
    g.setOpps('Ld', 'Pd', [
      { id: 'late', stage: 's-new', created: '2026-10-06T06:30:00.000Z', changed: '2026-10-06T06:30:00.000Z', contactName: 'Lead late' },
      { id: 'early', stage: 's-new', created: '2026-10-06T07:30:00.000Z', changed: '2026-10-06T07:30:00.000Z', contactName: 'Lead early' },
    ]);
    repo.ensureClientState(id);
    repo.upsertStages(id, STAGES, new Map());
    repo.setMapping(id, [{ ghlStageId: 's-new', canonicalStage: 'new' }], 't', isoAt(T0));
    await syncClient(id, { trigger: 'timer', deps: g.deps });

    expect(names(listLeadsPage(admin, { from: '2026-10-05', to: '2026-10-05' }, T0).rows)).toEqual(['late']);
    expect(names(listLeadsPage(admin, { from: '2026-10-06', to: '2026-10-06' }, T0).rows)).toEqual(['early']);
    expect(listLeadsPage(admin, { from: '2026-10-05', to: '2026-10-06' }, T0).total).toBe(2);
  });

  it('the stage summary ignores the stage filter but respects the others', async () => {
    await many();
    const r = listLeadsPage(admin, { stage: 'new', source: 'Website' }, T0);
    expect(r.rows.every((x) => x.stage === 'new')).toBe(true);
    // all Website leads, split by stage — not just the "new" ones
    const websiteTotal = Object.values(r.stageSummary).reduce((a, b) => a + b, 0);
    expect(websiteTotal).toBe(listLeadsPage(admin, { source: 'Website' }, T0).total);
    expect(r.stageSummary.contacted + r.stageSummary.booked).toBeGreaterThan(0);
  });

  it('shows leads in an unmapped stage as Unmapped and filterable', async () => {
    await seed([opp('U', 's-mystery', HOUR), opp('K', 's-new', HOUR)]);
    const r = listLeadsPage(admin, { stage: 'unmapped' }, T0);
    expect(names(r.rows)).toEqual(['U']);
    expect(r.rows[0].stage).toBeNull();
    expect(r.stageSummary.unmapped).toBe(1);
  });

  it('exports exactly the filtered view — beyond one page — and nothing else', async () => {
    await many();
    const csv = exportLeadsCsv(admin, { stage: 'new', pageSize: 3 }, T0);
    const lines = csv.trim().split('\r\n');
    expect(lines).toHaveLength(1 + 10); // header + every "new" lead, not just 3
    expect(lines.slice(1).every((l) => l.includes(',New,'))).toBe(true);
    expect(csv).not.toMatch(/@/); // names only: no emails anywhere
  });

  it('a lead\'s detail carries its history and a link built from the configured base URL', async () => {
    await seed([opp('H', 's-new', HOUR)]);
    const id = listLeadsPage(admin, {}, T0).rows[0].id;
    const d = getLeadDetail(admin, id, T0);
    expect(d.history).toEqual([expect.objectContaining({ from: null, to: 'new' })]);
    expect(d.ghlUrl).toMatch(/^https:\/\/app\.gohighlevel\.com\/v2\/location\/L-[a-z0-9]+\/opportunities\/list\/H\?tab=OpportunityDetails$/);
    expect(d.standard).toMatchObject({ unit: 'minutes', value: 5 });
  });
});

describe('overview', () => {
  it('counts leads in the window by their current stage and never reports 0% for n/a', async () => {
    await seed([opp('a', 's-new', HOUR), opp('b', 's-new', HOUR)], 'Overview Client');
    await seed([], 'Empty Client');
    const o = getOverview(admin, 30, T0);
    const filled = o.clients.find((c) => c.name === 'Overview Client')!;
    expect(filled.leads).toBe(2);
    expect(filled.byStage.new).toBe(2);
    // two leads, nobody contacted: contact rate is a real 0%, booking has no denominator → n/a
    expect(filled.rates.contact).toMatchObject({ num: 0, den: 2, pct: 0 });
    expect(filled.rates.booking.pct).toBeNull();
    expect(filled.rates.show.pct).toBeNull();

    const empty = o.clients.find((c) => c.name === 'Empty Client')!;
    expect(empty.leads).toBe(0);
    expect(empty.rates.contact.pct).toBeNull();
  });

  it('puts churned clients last and never flags them', async () => {
    const churned = addClient({ name: 'Aardvark Churned', clientStatus: 'Churned' });
    repo.ensureClientState(churned);
    await seed([], 'Zebra Active');
    const o = getOverview(admin, 30, T0);
    expect(o.clients.map((c) => c.name)).toEqual(['Zebra Active', 'Aardvark Churned']);
    expect(o.clients[1].flags).toEqual([]);
  });

  it('falls back to 30 days for an unsupported window', () => {
    expect(getOverview(admin, 12, T0).windowDays).toBe(30);
    expect(getOverview(admin, 7, T0).windowDays).toBe(7);
  });
});
