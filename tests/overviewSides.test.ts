import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb } from '@/lib/db';
import { overviewLiveIdle, resetOverviewLiveForTests } from '@/lib/overviewLive';
import { FakeGhl, FakeStage, STAGES, T0, addClient, clientRow } from './leadTracker/harness';

// GET /api/admin/overview?side=… — the two sides of Client Success. Each side gets only its
// own clients (and spends GoHighLevel/Meta calls only on them), and an ALF facility's
// appointments are its TOURS: counted from a "Tour Booked" stage and everything after it, and
// completed unless the lead sits in a No-Show or Rescheduled stage.

let currentSession: unknown = null;
vi.mock('next-auth', () => ({ getServerSession: vi.fn(async () => currentSession) }));

const calls: string[] = [];
let g: FakeGhl;

const ADMIN = { user: { role: 'admin', email: 'someone.else@example.com' } };

const FACILITY_STAGES: FakeStage[] = [
  { id: 'f-new', name: 'New Lead', position: 0 },
  { id: 'f-contacted', name: 'Contacted', position: 1 },
  { id: 'f-booked', name: 'Tour Booked', position: 2 },
  { id: 'f-toured', name: 'Toured', position: 3 },
  { id: 'f-noshow', name: 'Tour No-Show', position: 4 },
  { id: 'f-resched', name: 'Tour Rescheduled', position: 5 },
  { id: 'f-moved', name: 'Moved In', position: 6 },
  { id: 'f-notour', name: 'No Tour - Not Interested', position: 7 },
];

const ago = (ms: number) => Date.now() - ms;
const o = (id: string, stage: string) => ({ id, stage, created: ago(3_600_000), name: `Lead ${id}` });

async function get(qs = '') {
  const { GET } = await import('@/app/api/admin/overview/route');
  return GET(new Request(`http://localhost/api/admin/overview${qs}`));
}
const rowsOf = async (qs = '') => (await (await get(qs)).json()) as Record<string, any>[];

function addFacility() {
  const id = addClient({
    name: 'Sunrise Memory Care', vertical: 'alf', apiKey: 'pit-alf',
    stages: { leads: 'f-new', contacted: 'f-contacted', inhome: 'f-booked' },
  });
  const { loc, pipe } = clientRow(id);
  g.setPipeline(loc, pipe, FACILITY_STAGES);
  g.setOpps(loc, pipe, [
    o('1', 'f-new'), o('2', 'f-new'), o('3', 'f-contacted'),
    o('4', 'f-booked'), o('5', 'f-booked'),
    o('6', 'f-toured'), o('7', 'f-toured'),
    o('8', 'f-noshow'), o('9', 'f-resched'),
    o('10', 'f-moved'),
    o('11', 'f-notour'),
  ]);
  return id;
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
    return g.deps.fetch(url, init ?? {});
  }));

  const id = addClient({ name: 'Alpha AV', apiKey: 'pit-av', stages: { leads: 's-new', contacted: 's-contacted', phone: 's-booked', inhome: 's-showed' } });
  const { loc, pipe } = clientRow(id);
  g.setPipeline(loc, pipe, STAGES);
  g.setOpps(loc, pipe, [o('a1', 's-new'), o('a2', 's-booked'), o('a3', 's-showed')]);
  addFacility();
});

describe('which clients each side lists', () => {
  it('gives AV only its own', async () => {
    expect((await rowsOf('?side=av')).map((r) => r.name)).toEqual(['Alpha AV']);
  });

  it('gives ALF only its own', async () => {
    expect((await rowsOf('?side=alf')).map((r) => r.name)).toEqual(['Sunrise Memory Care']);
  });

  it('lists everyone when no side is asked for', async () => {
    expect((await rowsOf()).map((r) => r.name).sort()).toEqual(['Alpha AV', 'Sunrise Memory Care']);
  });

  it('ignores a side it does not know rather than hiding everyone', async () => {
    expect(await rowsOf('?side=other')).toHaveLength(2);
  });

  it('does not call GoHighLevel for the other side\'s clients', async () => {
    await rowsOf('?side=alf');
    await overviewLiveIdle();
    const { loc: avLoc } = clientRow(Number((getDb().prepare(`SELECT id FROM clients WHERE vertical = 'av'`).get() as { id: number }).id));
    expect(calls.some((u) => new RegExp(`location(_i|I)d=${avLoc}(&|$)`).test(u))).toBe(false);
    expect(calls.some((u) => u.includes('/opportunities/search'))).toBe(true);
  });
});

describe('an ALF facility counts tours where AV counts appointments', () => {
  it('counts every lead that ever reached a tour, and completes it unless it is a no-show or rescheduled', async () => {
    const [row] = await rowsOf('?side=alf');
    expect(row.cached_leads).toBe(11);
    // tour booked 2 + toured 2 + no-show 1 + rescheduled 1 + moved in 1; "No Tour" and the early stages are not tours
    expect(row.appointments).toBe(7);
    expect(row.no_show).toBe(2);
    expect(row.shows).toBe(5);
    expect(Math.round(row.show_pct)).toBe(71);
    // contact % = (contacted + tours) / leads, the same formula AV uses with appointments
    expect(Math.round(row.contact_pct)).toBe(Math.round(((1 + 7) / 11) * 100));
  });

  it('leaves AV counting appointments the way it always has', async () => {
    const [row] = await rowsOf('?side=av');
    expect(row.cached_leads).toBe(3);
    expect(row.appointments).toBe(2); // the booked call and the in-home estimate
  });
});

describe('moving a client between sides', () => {
  it('re-counts it straight away — the figures kept for its old side are not shown', async () => {
    const [before] = await rowsOf('?side=av');
    expect(before.name).toBe('Alpha AV');
    expect(before.appointments).toBe(2);
    await overviewLiveIdle();

    // Alpha moves to the ALF side, onto a facility-style pipeline.
    const id = before.id as number;
    const { loc, pipe } = clientRow(id);
    g.setPipeline(loc, pipe, FACILITY_STAGES);
    g.setOpps(loc, pipe, [o('x1', 'f-booked'), o('x2', 'f-toured'), o('x3', 'f-noshow')]);
    getDb().prepare(`UPDATE clients SET vertical = 'alf', stage_inhome = 'f-booked' WHERE id = ?`).run(id);

    const moved = (await rowsOf('?side=alf')).find((r) => r.id === id)!;
    expect(moved.appointments).toBe(3);
    expect(moved.no_show).toBe(1);
    expect(moved.shows).toBe(2);
    expect((await rowsOf('?side=av')).map((r) => r.name)).toEqual([]);
  });
});
