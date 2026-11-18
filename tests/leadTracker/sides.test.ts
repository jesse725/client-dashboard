import { beforeEach, describe, expect, it } from 'vitest';
import { getDb } from '@/lib/db';
import { TrackerInputError, actorFromSession } from '@/lib/leadTracker/access';
import * as repo from '@/lib/leadTracker/repo';
import { getAlerts, getOverview, listLeadsPage, parseLeadsParams, previewSetup } from '@/lib/leadTracker/store';
import { listBillingAlerts } from '@/lib/metaBilling';
import { T0, addClient, isoAt, resetTrackerData } from './harness';

// The two sides of Client Success (AV and ALF) each show only their own clients — in the Lead
// Tracker overview, the lead pool, the Meta billing alerts and the "set up every client" plan.
// Asking for no side still means everyone (the team's own page does that).

const admin = actorFromSession(
  { user: { role: 'admin', id: '1', email: 'admin@example.com' } },
  { adminUserExists: () => true, employeeIsActive: () => true },
)!;

let av: number;
let alf: number;

function lead(clientId: number, opp: string, name: string, over: Partial<repo.LeadRow> = {}) {
  repo.insertLead({
    clientId, ghlOpportunityId: opp, ghlContactId: `c-${opp}`, contactName: name, source: over.source ?? 'Facebook form',
    ghlStageId: 's-new', ghlStageName: 'New Lead', ghlStatus: 'open', ghlStageChangedAt: isoAt(T0 - 3_600_000),
    currentStage: 'new', createdAt: isoAt(T0 - 3_600_000), stageChangedAt: isoAt(T0 - 3_600_000),
    appointmentAt: null, appointmentCheckedAt: null, reachedOrder: 0, callbackDueAt: null,
    firstSeenAt: isoAt(T0), missedSyncs: 0, removedAt: null, updatedAt: isoAt(T0), ...over,
  });
}

function alert(clientId: number, headline: string) {
  getDb().prepare(
    `INSERT INTO meta_account_state (client_id, checked_at, reachable, kind, severity, code, headline, detail, issue_since)
     VALUES (?, ?, 1, 'billing', 'error', 'payment_failed', ?, 'Their card was declined.', ?)`,
  ).run(clientId, isoAt(T0), headline, isoAt(T0 - 86_400_000));
}

beforeEach(() => {
  resetTrackerData();
  getDb().exec('DELETE FROM meta_account_state; DELETE FROM clients;');
  av = addClient({ name: 'Smart Wire AV', vertical: 'av' });
  alf = addClient({ name: 'Sunrise Memory Care', vertical: 'alf' });
  for (const id of [av, alf]) repo.ensureClientState(id);
  lead(av, 'av-1', 'AV Lead One', { source: 'Facebook form' });
  lead(av, 'av-2', 'AV Lead Two', { source: 'Google' });
  lead(alf, 'alf-1', 'ALF Lead One', { source: 'Instagram' });
  alert(av, 'AV card declined');
  alert(alf, 'ALF card declined');
});

describe('a client is AV unless it was put on the ALF side', () => {
  it('defaults to AV, which is what every client was before the column existed', () => {
    const id = Number(getDb().prepare(`INSERT INTO clients (name, slug) VALUES ('Old Client', 'old-client')`).run().lastInsertRowid);
    expect((getDb().prepare('SELECT vertical FROM clients WHERE id = ?').get(id) as { vertical: string }).vertical).toBe('av');
  });
});

describe('Lead Tracker overview', () => {
  const names = (side?: 'av' | 'alf') => getOverview(admin, 30, T0, side).clients.map((c) => c.name).sort();

  it('lists only the asked-for side\'s clients', () => {
    expect(names('av')).toEqual(['Smart Wire AV']);
    expect(names('alf')).toEqual(['Sunrise Memory Care']);
  });

  it('lists everyone when no side is given', () => {
    expect(names()).toEqual(['Smart Wire AV', 'Sunrise Memory Care']);
  });

  it('counts each side\'s own leads', () => {
    expect(getOverview(admin, 30, T0, 'av').clients[0].leads).toBe(2);
    expect(getOverview(admin, 30, T0, 'alf').clients[0].leads).toBe(1);
  });
});

describe('Lead pool', () => {
  it('shows only that side\'s leads, its clients, its sources and its stage counts', () => {
    const alfPage = listLeadsPage(admin, { side: 'alf' }, T0);
    expect(alfPage.rows.map((r) => r.contactName)).toEqual(['ALF Lead One']);
    expect(alfPage.total).toBe(1);
    expect(alfPage.clients.map((c) => c.name)).toEqual(['Sunrise Memory Care']);
    expect(alfPage.sources).toEqual(['Instagram']);
    expect(alfPage.stageSummary.new).toBe(1);

    const avPage = listLeadsPage(admin, { side: 'av' }, T0);
    expect(avPage.rows.map((r) => r.contactName).sort()).toEqual(['AV Lead One', 'AV Lead Two']);
    expect(avPage.sources).toEqual(['Facebook form', 'Google']);
    expect(avPage.stageSummary.new).toBe(2);
  });

  it('shows everyone when no side is given', () => {
    const page = listLeadsPage(admin, {}, T0);
    expect(page.total).toBe(3);
    expect(page.clients).toHaveLength(2);
  });

  it('keeps a side filter when one client is chosen — an AV client picked on the ALF side finds nothing', () => {
    expect(listLeadsPage(admin, { side: 'alf', clientId: av }, T0).total).toBe(0);
    expect(listLeadsPage(admin, { side: 'alf', clientId: alf }, T0).total).toBe(1);
  });

  it('reads ?side= from the query string and refuses anything else', () => {
    expect(parseLeadsParams(new URLSearchParams('side=alf')).side).toBe('alf');
    expect(parseLeadsParams(new URLSearchParams('side=av&stage=new')).side).toBe('av');
    expect(parseLeadsParams(new URLSearchParams('')).side).toBeUndefined();
    expect(() => parseLeadsParams(new URLSearchParams('side=both'))).toThrow(TrackerInputError);
  });
});

describe('Meta billing alerts', () => {
  it('are narrowed to the side, and the count of watched accounts with them', () => {
    const alfAlerts = getAlerts(admin, T0, 'alf');
    expect(alfAlerts.alerts.map((a) => a.clientName)).toEqual(['Sunrise Memory Care']);
    expect(alfAlerts.monitored).toBe(1);

    const avAlerts = getAlerts(admin, T0, 'av');
    expect(avAlerts.alerts.map((a) => a.clientName)).toEqual(['Smart Wire AV']);

    const all = getAlerts(admin, T0);
    expect(all.alerts).toHaveLength(2);
    expect(all.monitored).toBe(2);
  });

  it('can be listed per side straight from the billing store', () => {
    expect(listBillingAlerts('alf').map((a) => a.clientId)).toEqual([alf]);
    expect(listBillingAlerts().map((a) => a.clientId).sort()).toEqual([av, alf].sort());
  });
});

describe('"Set up every client" plan', () => {
  it('only covers the side it was asked for', () => {
    const stages = [{ id: 'st-new', name: 'New Lead', position: 0 }];
    for (const id of [av, alf]) repo.upsertStages(id, stages, new Map([['st-new', 'new']]));

    expect(previewSetup(admin, 'alf').clientsToSetUp).toBe(1);
    expect(previewSetup(admin, 'av').clientsToSetUp).toBe(1);
    expect(previewSetup(admin).clientsToSetUp).toBe(2);
  });
});
