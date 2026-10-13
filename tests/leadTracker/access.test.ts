/// <reference types="vite/client" />
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb } from '@/lib/db';
import { TrackerAccessError, actorFromSession, trackerRoute } from '@/lib/leadTracker/access';
import * as store from '@/lib/leadTracker/store';
import { addClient, resetTrackerData } from './harness';

// next-auth's getServerSession is the only thing that tells a route who is
// calling; everything else (lib/auth.ts, the route handlers, the database) is real.
let currentSession: unknown = null;
vi.mock('next-auth', () => ({ getServerSession: vi.fn(async () => currentSession) }));

// ── Every tracker route, and who may call it ────────────────────────────────
type Level = 'view' | 'admin';
interface Call { method: string; level: Level; url: string; body?: unknown; params?: Record<string, string> }

const ROUTES: Record<string, Call[]> = {
  'app/api/tracker/overview/route.ts': [{ method: 'GET', level: 'view', url: '/api/tracker/overview' }],
  'app/api/tracker/leads/route.ts': [{ method: 'GET', level: 'view', url: '/api/tracker/leads?tab=needs_call' }],
  'app/api/tracker/leads/[id]/route.ts': [{ method: 'GET', level: 'view', url: '/api/tracker/leads/1', params: { id: '1' } }],
  'app/api/tracker/export/route.ts': [{ method: 'GET', level: 'admin', url: '/api/tracker/export' }],
  'app/api/tracker/sync/route.ts': [{ method: 'POST', level: 'view', url: '/api/tracker/sync', body: { clientId: 1 } }],
  'app/api/tracker/setup/route.ts': [
    { method: 'GET', level: 'admin', url: '/api/tracker/setup' },
    { method: 'POST', level: 'admin', url: '/api/tracker/setup', body: { confirm: true } },
  ],
  'app/api/tracker/alerts/route.ts': [
    { method: 'GET', level: 'view', url: '/api/tracker/alerts' },
    { method: 'POST', level: 'view', url: '/api/tracker/alerts', body: { refresh: true } },
  ],
  'app/api/tracker/settings/route.ts': [
    { method: 'GET', level: 'admin', url: '/api/tracker/settings' },
    { method: 'PUT', level: 'admin', url: '/api/tracker/settings', body: {} },
  ],
  'app/api/tracker/clients/[id]/mapping/route.ts': [
    { method: 'GET', level: 'admin', url: '/api/tracker/clients/1/mapping', params: { id: '1' } },
    { method: 'PUT', level: 'admin', url: '/api/tracker/clients/1/mapping', body: { assignments: [] }, params: { id: '1' } },
  ],
  'app/api/tracker/clients/[id]/mapping/refresh/route.ts': [
    { method: 'POST', level: 'admin', url: '/api/tracker/clients/1/mapping/refresh', body: {}, params: { id: '1' } },
  ],
  'app/api/tracker/clients/[id]/mapping/copy/route.ts': [
    { method: 'POST', level: 'admin', url: '/api/tracker/clients/1/mapping/copy', body: { targetClientIds: [] }, params: { id: '1' } },
  ],
  'app/api/tracker/clients/[id]/reconcile/route.ts': [
    { method: 'GET', level: 'admin', url: '/api/tracker/clients/1/reconcile', params: { id: '1' } },
  ],
};

const moduleLoaders = import.meta.glob('../../app/api/tracker/**/route.ts');
const normalise = (p: string) => p.replace(/^(\.\.\/)+/, '');

const ALL_CALLS = Object.entries(ROUTES).flatMap(([file, calls]) => calls.map((c) => ({ file, ...c })));
const VIEW_CALLS = ALL_CALLS.filter((c) => c.level === 'view');
const ADMIN_CALLS = ALL_CALLS.filter((c) => c.level === 'admin');

async function invoke(c: (typeof ALL_CALLS)[number]): Promise<Response> {
  const key = Object.keys(moduleLoaders).find((k) => normalise(k) === c.file)!;
  const mod = (await moduleLoaders[key]()) as Record<string, (req: Request, ctx?: unknown) => Promise<Response>>;
  const handler = mod[c.method];
  expect(typeof handler, `${c.file} should export ${c.method}`).toBe('function');
  const req = new Request(`http://localhost${c.url}`, {
    method: c.method,
    headers: { 'content-type': 'application/json' },
    body: c.body === undefined ? undefined : JSON.stringify(c.body),
  });
  return handler(req, c.params ? { params: Promise.resolve(c.params) } : undefined);
}

// ── Session fixtures ─────────────────────────────────────────────────────────
interface Employee { id: number; role: string; name: string }
let employees: Employee[] = [];
let adminUserId = 0;

const as = (user: Record<string, unknown> | null) => { currentSession = user ? { user } : null; };
const clientSession = () => as({ role: 'client', clientId: '1', id: 'client-1', email: 'owner@client.test', name: 'Client Owner' });
const teamSession = (e: Employee) => as({ role: 'employee', employeeId: String(e.id), id: `employee-${e.id}`, email: `${e.name}@team.test`, name: e.name });
const adminSession = () => as({ role: 'admin', id: String(adminUserId), email: 'admin@team.test', name: 'Admin' });

beforeAll(() => {
  const db = getDb();
  employees = db.prepare('SELECT id, role, name FROM employees WHERE active = 1 ORDER BY id').all() as Employee[];
  adminUserId = (db.prepare(`SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1`).get() as { id: number }).id;
});

beforeEach(() => {
  currentSession = null;
  resetTrackerData();
  // Some routes (sync, stage refresh, setup) would call GoHighLevel if a client
  // with credentials existed. Nothing here may touch the real network.
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network disabled in tests'); }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('route inventory', () => {
  it('every route file under app/api/tracker is in the matrix above (and vice versa)', () => {
    const found = Object.keys(moduleLoaders).map(normalise).sort();
    expect(found).toEqual(Object.keys(ROUTES).sort());
  });

  it('every exported handler is covered, and each registered method exists', async () => {
    for (const key of Object.keys(moduleLoaders)) {
      const file = normalise(key);
      const mod = (await moduleLoaders[key]()) as Record<string, unknown>;
      const exported = Object.keys(mod).filter((k) => ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'].includes(k)).sort();
      const registered = ROUTES[file].map((c) => c.method).sort();
      expect(exported, `methods exported by ${file}`).toEqual(registered);
    }
  });

  it('seeded the team the matrix needs (a media buyer, a CSM, a setter…)', () => {
    expect(employees.length).toBeGreaterThanOrEqual(3);
    expect(employees.some((e) => e.role === 'Media Buyer')).toBe(true);
    expect(employees.some((e) => e.role === 'CSM')).toBe(true);
    expect(adminUserId).toBeGreaterThan(0);
  });
});

describe('nobody signed in', () => {
  it.each(ALL_CALLS.map((c) => [`${c.method} ${c.url}`, c] as const))('%s → 401', async (_n, c) => {
    as(null);
    expect((await invoke(c)).status).toBe(401);
  });
});

describe('a client session gets nothing, on every endpoint', () => {
  it.each(ALL_CALLS.map((c) => [`${c.method} ${c.url}`, c] as const))('%s → 403 with no data', async (_n, c) => {
    clientSession();
    const res = await invoke(c);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
  });

  it('a client session that also carries an employeeId is still refused', async () => {
    // Password logins attach employeeId to any linked user, so this shape can exist.
    as({ role: 'client', clientId: '1', id: '5', employeeId: String(employees[0].id), email: 'linked@client.test' });
    for (const c of ALL_CALLS) expect((await invoke(c)).status, `${c.method} ${c.url}`).toBe(403);
  });

  it('a client cannot probe lead ids — a missing lead is a 403, not a 404', async () => {
    clientSession();
    const res = await invoke({ file: 'app/api/tracker/leads/[id]/route.ts', method: 'GET', level: 'view', url: '/api/tracker/leads/999999', params: { id: '999999' } });
    expect(res.status).toBe(403);
  });
});

describe('team members (each seeded role)', () => {
  it('can use every view endpoint', async () => {
    for (const e of employees) {
      teamSession(e);
      for (const c of VIEW_CALLS) {
        const status = (await invoke(c)).status;
        expect([401, 403], `${e.role} ${c.method} ${c.url}`).not.toContain(status);
      }
    }
  });

  it('are refused every admin-only endpoint — CSV export, settings, stage mapping', async () => {
    for (const e of employees) {
      teamSession(e);
      for (const c of ADMIN_CALLS) {
        const res = await invoke(c);
        expect(res.status, `${e.role} ${c.method} ${c.url}`).toBe(403);
        expect(await res.json()).toEqual({ error: 'Forbidden' });
      }
    }
  });

  it('see the overview as a team viewer, never an admin one', async () => {
    teamSession(employees[0]);
    const body = await (await invoke(ALL_CALLS.find((c) => c.url === '/api/tracker/overview')!)).json();
    expect(body.viewer.level).toBe('team');
  });

  it('lose access the moment they are deactivated, even with a live session', async () => {
    const e = employees[0];
    teamSession(e);
    expect((await invoke(VIEW_CALLS[0])).status).not.toBe(403);
    getDb().prepare('UPDATE employees SET active = 0 WHERE id = ?').run(e.id);
    try {
      for (const c of ALL_CALLS) expect((await invoke(c)).status, `${c.method} ${c.url}`).toBe(403);
    } finally {
      getDb().prepare('UPDATE employees SET active = 1 WHERE id = ?').run(e.id);
    }
  });

  it('an employee session with a missing or unknown employee id is refused', async () => {
    as({ role: 'employee', employeeId: null, id: 'employee-x', email: 'x@team.test' });
    expect((await invoke(VIEW_CALLS[0])).status).toBe(403);
    as({ role: 'employee', employeeId: '987654', id: 'employee-987654', email: 'x@team.test' });
    expect((await invoke(VIEW_CALLS[0])).status).toBe(403);
  });
});

describe('admins', () => {
  it('can use every endpoint', async () => {
    adminSession();
    for (const c of ALL_CALLS) {
      const status = (await invoke(c)).status;
      expect([401, 403], `${c.method} ${c.url}`).not.toContain(status);
    }
  });

  it('see the overview as an admin viewer', async () => {
    adminSession();
    const body = await (await invoke(ALL_CALLS.find((c) => c.url === '/api/tracker/overview')!)).json();
    expect(body.viewer.level).toBe('admin');
  });

  it('are refused when their user record no longer exists', async () => {
    as({ role: 'admin', id: '987654', email: 'ghost@team.test' });
    for (const c of ALL_CALLS) expect((await invoke(c)).status, `${c.method} ${c.url}`).toBe(403);
  });

  it('a linked admin (admin + employeeId) is an admin, not a downgraded team member', async () => {
    as({ role: 'admin', id: String(adminUserId), employeeId: String(employees[0].id), email: 'admin@team.test' });
    for (const c of ADMIN_CALLS) expect([401, 403]).not.toContain((await invoke(c)).status);
  });

  it('can export the filtered view as CSV', async () => {
    adminSession();
    const id = addClient({ name: 'CSV Client' });
    getDb().prepare(
      `INSERT INTO tracker_leads (client_id, ghl_opportunity_id, contact_name, created_at, stage_changed_at, first_seen_at, updated_at)
       VALUES (?, 'o1', '=cmd|calc', '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z')`,
    ).run(id);
    const res = await invoke({ file: 'app/api/tracker/export/route.ts', method: 'GET', level: 'admin', url: '/api/tracker/export' });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/text\/csv/);
    const text = await res.text();
    expect(text.split('\r\n')[0]).toMatch(/^Contact,Client,Stage/);
    expect(text).toContain("'=cmd|calc"); // formula neutralised
    expect(text).toContain('CSV Client');
  });
});

describe('the data layer refuses on its own', () => {
  const noActor = null;
  const team = () => actorFromSession({ user: { role: 'employee', employeeId: '1' } }, { adminUserExists: () => false, employeeIsActive: () => true })!;
  const adminActor = () => actorFromSession({ user: { role: 'admin', id: '1' } }, { adminUserExists: () => true, employeeIsActive: () => false })!;

  it('every store function throws for a missing actor', async () => {
    expect(() => store.getOverview(noActor)).toThrow(TrackerAccessError);
    expect(() => store.listLeadsPage(noActor, {})).toThrow(TrackerAccessError);
    expect(() => store.getLeadDetail(noActor, 1)).toThrow(TrackerAccessError);
    expect(() => store.exportLeadsCsv(noActor, {})).toThrow(TrackerAccessError);
    expect(() => store.getSettings(noActor)).toThrow(TrackerAccessError);
    expect(() => store.updateSettings(noActor, {})).toThrow(TrackerAccessError);
    expect(() => store.getMapping(noActor, 1)).toThrow(TrackerAccessError);
    expect(() => store.saveMapping(noActor, 1, {})).toThrow(TrackerAccessError);
    expect(() => store.copyMapping(noActor, 1, {})).toThrow(TrackerAccessError);
    expect(() => store.syncAllInBackground(noActor)).toThrow(TrackerAccessError);
    await expect(store.syncNow(noActor, 1)).rejects.toThrow(TrackerAccessError);
    await expect(store.refreshMapping(noActor, 1)).rejects.toThrow(TrackerAccessError);
    await expect(store.reconcile(noActor, 1)).rejects.toThrow(TrackerAccessError);
  });

  it('a team actor is refused every admin operation even if a route forgot its guard', async () => {
    const a = team();
    expect(() => store.exportLeadsCsv(a, {})).toThrow(TrackerAccessError);
    expect(() => store.getSettings(a)).toThrow(TrackerAccessError);
    expect(() => store.updateSettings(a, {})).toThrow(TrackerAccessError);
    expect(() => store.getMapping(a, 1)).toThrow(TrackerAccessError);
    expect(() => store.saveMapping(a, 1, {})).toThrow(TrackerAccessError);
    expect(() => store.copyMapping(a, 1, {})).toThrow(TrackerAccessError);
    await expect(store.refreshMapping(a, 1)).rejects.toThrow(TrackerAccessError);
    await expect(store.reconcile(a, 1)).rejects.toThrow(TrackerAccessError);
  });

  it('a team actor can still read', () => {
    expect(() => store.getOverview(team())).not.toThrow();
    expect(() => store.listLeadsPage(team(), {})).not.toThrow();
  });

  it('actors can only be made from an admin or an active employee session', () => {
    const none = { adminUserExists: () => false, employeeIsActive: () => false };
    expect(actorFromSession(null)).toBeNull();
    expect(actorFromSession({ user: null })).toBeNull();
    expect(actorFromSession({ user: { role: 'client', id: '3' } }, { adminUserExists: () => true, employeeIsActive: () => true })).toBeNull();
    expect(actorFromSession({ user: { role: 'client', employeeId: '3' } }, { adminUserExists: () => true, employeeIsActive: () => true })).toBeNull();
    expect(actorFromSession({ user: { role: 'admin', id: '3' } }, none)).toBeNull();
    expect(actorFromSession({ user: { role: 'employee', employeeId: '3' } }, none)).toBeNull();
    expect(actorFromSession({ user: { role: 'admin', id: 'not-a-number' } }, { adminUserExists: () => true, employeeIsActive: () => true })).toBeNull();
    expect(adminActor().level).toBe('admin');
    expect(team().level).toBe('team');
  });
});

describe('the route wrapper', () => {
  it('turns an unexpected error into a bare 500 with no internals', async () => {
    adminSession();
    const route = trackerRoute('view', async () => { throw new Error('SELECT * FROM secrets blew up'); });
    const res = await route(new Request('http://localhost/x'));
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toMatch(/secrets|SELECT/);
  });

  it('never runs the handler for a forbidden caller', async () => {
    clientSession();
    const handler = vi.fn(async () => new Response('x'));
    const res = await trackerRoute('view', handler)(new Request('http://localhost/x'));
    expect(res.status).toBe(403);
    expect(handler).not.toHaveBeenCalled();
  });
});
