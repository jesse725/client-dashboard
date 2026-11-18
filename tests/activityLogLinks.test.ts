import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb } from '@/lib/db';
import { addClient } from './leadTracker/harness';

// The activity log hands each client review a ready-made link to that client's Meta ad
// account (the page puts it beside a link to the client's dashboard). The media buyer's
// login can read these routes, so what is sent must be the finished link only.

let currentSession: unknown = null;
vi.mock('next-auth', () => ({ getServerSession: vi.fn(async () => currentSession) }));

const ADMIN = { user: { role: 'admin', email: 'someone@example.com' } };
const MEDIA_BUYER = { user: { role: 'employee', employeeId: '7', email: 'buyer@example.com', name: 'Media Buyer' } };
const A_CLIENT = { user: { role: 'client', clientId: '1', email: 'client@example.com' } };

const TOKEN = 'EAAB' + 'q'.repeat(40);

let logId: number;
const ids: Record<string, number> = {};

function review(clientId: number | null, name: string) {
  getDb().prepare('INSERT INTO activity_log_clients (activity_log_id, client_id, client_name) VALUES (?, ?, ?)').run(logId, clientId, name);
}

async function getLog() {
  const { GET } = await import('@/app/api/activity-log/[id]/route');
  return GET(new Request(`http://localhost/api/activity-log/${logId}`), { params: Promise.resolve({ id: String(logId) }) });
}
async function getSummary(query = '') {
  const { GET } = await import('@/app/api/admin/activity-log/management-summary/route');
  return GET(new Request(`http://localhost/api/admin/activity-log/management-summary${query}`));
}

beforeEach(() => {
  const db = getDb();
  db.exec('DELETE FROM activity_log_clients; DELETE FROM activity_logs; DELETE FROM clients;');
  currentSession = MEDIA_BUYER;

  // Three live clients, set up the three ways a client can be: a saved link, only a Meta
  // account, and neither — plus a review of a client that has since been deleted.
  ids.saved = addClient({ name: 'Saved Link AV' });
  ids.meta = addClient({ name: 'Meta Only AV' });
  ids.none = addClient({ name: 'No Link AV' });
  const set = db.prepare('UPDATE clients SET ad_account_url = ?, meta_ad_account_id = ?, meta_access_token = ?, onboard_status = ? WHERE id = ?');
  set.run('https://adsmanager.facebook.com/adsmanager/manage/campaigns?act=555555555&business_id=9', 'act_555555555', TOKEN, 'active', ids.saved);
  set.run(null, 'act_123456789', TOKEN, 'active', ids.meta);
  set.run(null, null, null, 'active', ids.none);

  logId = Number(db.prepare(`INSERT INTO activity_logs (employee_id, media_buyer_name, log_date, day_of_week) VALUES (NULL, 'Media Buyer', '2026-10-20', 'Tuesday')`).run().lastInsertRowid);
  review(ids.saved, 'Saved Link AV');
  review(ids.meta, 'Meta Only AV');
  review(ids.none, 'No Link AV');
  review(null, 'Deleted Client AV');
});

describe('GET /api/activity-log/[id] — ad account links', () => {
  it('gives each review the right link for that client', async () => {
    const res = await getLog();
    expect(res.status).toBe(200);
    const { clients } = await res.json();
    const byName = Object.fromEntries(clients.map((c: { client_name: string; ad_account_link: string | null }) => [c.client_name, c.ad_account_link]));
    expect(byName).toEqual({
      'Saved Link AV': 'https://adsmanager.facebook.com/adsmanager/manage/campaigns?act=555555555&business_id=9', // what was entered wins
      'Meta Only AV': 'https://www.facebook.com/adsmanager/manage/campaigns?act=123456789', //                      Ads Manager for the connected account
      'No Link AV': null,
      'Deleted Client AV': null, //                                                                                 the review outlives the client
    });
  });

  it('keeps the client ids the page needs for its dashboard link', async () => {
    const { clients } = await (await getLog()).json();
    expect(clients.map((c: { client_id: number | null }) => c.client_id)).toEqual([ids.saved, ids.meta, ids.none, null]);
  });

  it('sends the finished link only — no token, and none of the fields it is built from', async () => {
    const text = await (await getLog()).text();
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain('meta_access_token');
    expect(text).not.toContain('_ad_account_url');
    expect(text).not.toContain('_meta_ad_account_id');
    expect(text).not.toContain('"meta_ad_account_id"');
  });

  it('is open to the media buyer and to admins, and to nobody else', async () => {
    for (const [session, status] of [[MEDIA_BUYER, 200], [ADMIN, 200], [A_CLIENT, 403], [null, 403]] as const) {
      currentSession = session;
      expect((await getLog()).status, JSON.stringify(session)).toBe(status);
    }
  });

  it('never hands a script address to the page, whatever was typed into the client', async () => {
    getDb().prepare('UPDATE clients SET ad_account_url = ? WHERE id = ?').run('javascript:alert(document.cookie)', ids.saved);
    const { clients } = await (await getLog()).json();
    const link = clients.find((c: { client_name: string }) => c.client_name === 'Saved Link AV').ad_account_link;
    expect(link).toBe('https://www.facebook.com/adsmanager/manage/campaigns?act=555555555'); // fell back to the connected account
  });
});

describe('GET /api/admin/activity-log/management-summary — ad account links', () => {
  it('has a link per client for the Media Buyer tab', async () => {
    currentSession = ADMIN;
    const res = await getSummary();
    expect(res.status).toBe(200);
    const { rows } = await res.json();
    const byName = Object.fromEntries(rows.map((r: { clientName: string; adAccountLink: string | null }) => [r.clientName, r.adAccountLink]));
    expect(byName).toEqual({
      'Saved Link AV': 'https://adsmanager.facebook.com/adsmanager/manage/campaigns?act=555555555&business_id=9',
      'Meta Only AV': 'https://www.facebook.com/adsmanager/manage/campaigns?act=123456789',
      'No Link AV': null,
    });
    expect(JSON.stringify(rows)).not.toContain(TOKEN);
  });

  it('is still for admins only', async () => {
    for (const session of [MEDIA_BUYER, A_CLIENT, null]) {
      currentSession = session;
      expect((await getSummary()).status).toBe(403);
    }
  });
});
