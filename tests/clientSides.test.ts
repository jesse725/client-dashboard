import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb } from '@/lib/db';
import { FakeGhl, FakeStage, T0 } from './leadTracker/harness';

// Putting a client on a side of Client Success: onboarding a facility (POST /api/clients) and
// moving a client between AV and ALF (PATCH /api/clients/[id]).

let currentSession: unknown = null;
vi.mock('next-auth', () => ({ getServerSession: vi.fn(async () => currentSession) }));

const ADMIN = { user: { role: 'admin', email: 'someone.else@example.com' } };

// A facility's pipeline: it has a call step too, which an ALF client must not pick up.
const PIPELINE: FakeStage[] = [
  { id: 'p-new', name: 'New Lead', position: 0 },
  { id: 'p-contacted', name: 'Contacted', position: 1 },
  { id: 'p-call', name: 'Discovery Call Booked', position: 2 },
  { id: 'p-tour', name: 'Tour Booked', position: 3 },
  { id: 'p-toured', name: 'Toured', position: 4 },
  { id: 'p-unq', name: 'Unqualified', position: 5 },
];

let g: FakeGhl;

function post(body: Record<string, unknown>) {
  return import('@/app/api/clients/route').then(({ POST }) => POST(new Request('http://localhost/api/clients', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Sunrise Memory Care', ...body }),
  }) as never));
}
function patch(id: number, body: Record<string, unknown>) {
  return import('@/app/api/clients/[id]/route').then(({ PATCH }) => PATCH(new Request(`http://localhost/api/clients/${id}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }) as never, { params: Promise.resolve({ id: String(id) }) }));
}
const row = (id: number) => getDb().prepare('SELECT * FROM clients WHERE id = ?').get(id) as Record<string, any>;

beforeEach(() => {
  getDb().exec('DELETE FROM clients; DELETE FROM users WHERE role = \'client\';');
  currentSession = ADMIN;
  g = new FakeGhl();
  g.nowMs = T0;
  g.setPipeline('loc-1', 'pipe-1', PIPELINE);
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => g.deps.fetch(String(input), init ?? {})));
});

describe('onboarding a client', () => {
  const connected = { ghl_api_key: 'pit-key', ghl_location_id: 'loc-1' };

  it('puts it on the AV side unless told otherwise, and finds its call and in-home stages as it always did', async () => {
    const res = await post({ ...connected, stage_inhome: undefined });
    expect(res.status).toBe(201);
    const c = row((await res.json()).id);
    expect(c.vertical).toBe('av');
    expect(c.stage_phone).toBe('p-call');
    expect(c.stage_leads).toBe('p-new');
  });

  it('puts a facility on the ALF side and finds its tour stage — not its call step', async () => {
    const res = await post({ ...connected, vertical: 'alf' });
    expect(res.status).toBe(201);
    const c = row((await res.json()).id);
    expect(c.vertical).toBe('alf');
    expect(c.stage_inhome).toBe('p-tour');
    expect(c.stage_phone).toBeNull();
    expect(c.stage_leads).toBe('p-new');
    expect(c.stage_contacted).toBe('p-contacted');
    expect(c.stage_unqualified).toBe('p-unq');
  });

  it('keeps a tour stage the admin chose by hand', async () => {
    const res = await post({ ...connected, vertical: 'alf', stage_inhome: 'p-toured' });
    expect(row((await res.json()).id).stage_inhome).toBe('p-toured');
  });

  it('refuses a side that is not AV or ALF, and creates nothing', async () => {
    const res = await post({ vertical: 'senior-living' });
    expect(res.status).toBe(400);
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM clients').get()).toEqual({ n: 0 });
  });
});

describe('moving a client between sides', () => {
  async function make(vertical?: string) {
    const res = await post(vertical ? { vertical } : {});
    return (await res.json()).id as number;
  }

  it('lets an admin move it to ALF and back', async () => {
    const id = await make();
    expect((await patch(id, { vertical: 'alf' })).status).toBe(200);
    expect(row(id).vertical).toBe('alf');
    expect((await patch(id, { vertical: 'av' })).status).toBe(200);
    expect(row(id).vertical).toBe('av');
  });

  it('refuses anything else, and leaves the client where it was', async () => {
    const id = await make('alf');
    expect((await patch(id, { vertical: 'tours' })).status).toBe(400);
    expect((await patch(id, { vertical: null })).status).toBe(400);
    expect(row(id).vertical).toBe('alf');
  });

  it('does not let a client move itself', async () => {
    const id = await make();
    currentSession = { user: { role: 'client', clientId: String(id), email: 'owner@example.com' } };
    expect((await patch(id, { vertical: 'alf' })).status).toBe(403);
    expect(row(id).vertical).toBe('av');
  });

  it('leaves the rest of an edit alone', async () => {
    const id = await make();
    await patch(id, { name: 'Renamed', vertical: 'alf' });
    expect(row(id)).toMatchObject({ name: 'Renamed', vertical: 'alf' });
  });
});
