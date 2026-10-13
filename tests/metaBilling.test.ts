import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb } from '@/lib/db';
import { isBillingAudience } from '@/lib/billingAudience';
import {
  BillingDeps, billingAlertsByClient, billingMonitorSummary, billingRuntime, checkAllBilling, classifyAccount,
  formatMinorUnits, listBillingAlerts, runBillingPass, startBillingMonitor, stopBillingMonitor,
} from '@/lib/metaBilling';
import { MetaAccountBilling, MetaApiError, fetchMetaAccountBilling } from '@/lib/meta';
import { actorFromSession } from '@/lib/leadTracker/access';
import { getAlerts, getOverview, recheckAlerts } from '@/lib/leadTracker/store';
import { evaluateFlags } from '@/lib/leadTracker/flags';
import { addClient, resetTrackerData } from './leadTracker/harness';

const admin = actorFromSession(
  { user: { role: 'admin', id: '1', email: 'admin@example.com' } },
  { adminUserExists: () => true, employeeIsActive: () => true },
)!;

const acct = (over: Partial<MetaAccountBilling> = {}): MetaAccountBilling => ({
  statusCode: 1, disableReason: 0, currency: 'USD', balance: null, amountSpent: null, spendCap: null, ...over,
});

describe('classifyAccount', () => {
  it('an active account with no cap is healthy', () => {
    expect(classifyAccount(acct())).toBeNull();
    expect(classifyAccount(acct({ statusCode: 201 }))).toBeNull();
    // a balance building up on an ACTIVE account is normal — it is charged at thresholds
    expect(classifyAccount(acct({ balance: 4_550 }))).toBeNull();
  });

  it('does not guess when Meta reports no status', () => {
    expect(classifyAccount(acct({ statusCode: null }))).toBeNull();
  });

  it('UNSETTLED is a billing error and names the balance due', () => {
    const f = classifyAccount(acct({ statusCode: 3, balance: 41_250 }))!;
    expect(f).toMatchObject({ kind: 'billing', severity: 'error', code: 'unsettled' });
    expect(f.detail).toContain('$412.50 due');
    expect(f.detail).toMatch(/Billing & payments/);
  });

  it('grace period and pending settlement are billing warnings — and do not claim ads are off', () => {
    const grace = classifyAccount(acct({ statusCode: 9 }))!;
    expect(grace).toMatchObject({ kind: 'billing', severity: 'warn', code: 'grace_period' });
    expect(grace.detail).not.toMatch(/ads (are|stop)s? off/i);
    expect(classifyAccount(acct({ statusCode: 8 }))).toMatchObject({ kind: 'billing', severity: 'warn', code: 'pending_settlement' });
  });

  it('disabled for payment risk is billing; disabled for any other reason is an account problem', () => {
    expect(classifyAccount(acct({ statusCode: 2, disableReason: 3 }))).toMatchObject({ kind: 'billing', severity: 'error', code: 'payment_risk' });
    const policy = classifyAccount(acct({ statusCode: 2, disableReason: 1 }))!;
    expect(policy).toMatchObject({ kind: 'account', severity: 'error', code: 'disabled' });
    expect(policy.detail).toContain('ads integrity policy');
    expect(policy.detail).toMatch(/not billing/);
  });

  it('a spending limit that has been reached is a billing error even on an active account', () => {
    const f = classifyAccount(acct({ spendCap: 100_000, amountSpent: 100_000 }))!;
    expect(f).toMatchObject({ kind: 'billing', severity: 'error', code: 'spend_cap' });
    expect(f.detail).toContain('$1,000.00 of its $1,000.00');
    // …and one that has not, or no cap at all (0), is fine
    expect(classifyAccount(acct({ spendCap: 100_000, amountSpent: 99_999 }))).toBeNull();
    expect(classifyAccount(acct({ spendCap: 0, amountSpent: 5_000_000 }))).toBeNull();
  });

  it('review, closure and unknown statuses are account problems, not billing', () => {
    expect(classifyAccount(acct({ statusCode: 7 }))).toMatchObject({ kind: 'account', code: 'risk_review' });
    expect(classifyAccount(acct({ statusCode: 100 }))).toMatchObject({ kind: 'account', code: 'pending_closure' });
    expect(classifyAccount(acct({ statusCode: 101 }))).toMatchObject({ kind: 'account', severity: 'error', code: 'closed' });
    expect(classifyAccount(acct({ statusCode: 999 }))).toMatchObject({ kind: 'account', code: 'unknown_status' });
  });
});

describe('formatMinorUnits', () => {
  it('turns cents into dollars, and leaves zero-decimal currencies alone', () => {
    expect(formatMinorUnits(41_250, 'USD')).toBe('$412.50');
    expect(formatMinorUnits(0, null)).toBe('$0.00');
    expect(formatMinorUnits(5_000, 'JPY')).toMatch(/5,000/);
  });
});

describe('who is told', () => {
  it('matches the media buyer and the CSM by job title, loosely', () => {
    for (const t of ['Media Buyer', 'media buyer', 'Senior Media Buyer / Creative', 'CSM', 'csm', 'Customer Success Manager']) {
      expect(isBillingAudience(t), t).toBe(true);
    }
    for (const t of ['Appointment Setter', 'Speed-to-lead / calls', 'Automations / GHL', 'Creative / Design', 'Onboarding VA / A2P', '', null, undefined]) {
      expect(isBillingAudience(t as string | null | undefined), String(t)).toBe(false);
    }
  });
});

// ── The monitor ──────────────────────────────────────────────────────────────
const SECRET = 'EAAB-super-secret-token-value';

function metaClient(name: string, over: { token?: string | null; account?: string | null; status?: string; onboard?: string } = {}) {
  const id = addClient({ name, clientStatus: over.status ?? 'Active', onboardStatus: over.onboard ?? 'active' });
  getDb().prepare('UPDATE clients SET meta_access_token = ?, meta_ad_account_id = ? WHERE id = ?').run(
    over.token === undefined ? SECRET : over.token,
    over.account === undefined ? `act_${100000 + id}` : over.account,
    id,
  );
  return id;
}

let nowMs = Date.parse('2026-10-13T15:00:00.000Z');
const answers = new Map<string, MetaAccountBilling | Error>();
const asked: string[] = [];
const deps: BillingDeps = {
  now: () => nowMs,
  fetchBilling: async (_token, account) => {
    asked.push(account);
    const a = answers.get(account);
    if (a instanceof Error) throw a;
    return a ?? acct();
  },
};

beforeEach(() => {
  resetTrackerData();
  getDb().exec('DELETE FROM meta_account_state; DELETE FROM clients');
  answers.clear();
  asked.length = 0;
  nowMs = Date.parse('2026-10-13T15:00:00.000Z');
  stopBillingMonitor();
  billingRuntime().lastPassAt = null; // the previous test's pass is not a "recent re-check"
});

afterEach(() => {
  stopBillingMonitor();
  vi.unstubAllGlobals();
});

const hours = (n: number) => n * 3_600_000;

describe('checkAllBilling', () => {
  it('records problems, leaves healthy accounts alone, and skips clients that cannot or should not be checked', async () => {
    const a = metaClient('Unsettled Co');
    const b = metaClient('Healthy Co');
    metaClient('No Token Co', { token: null });
    metaClient('Churned Co', { status: 'Churned' });
    metaClient('Pending Co', { onboard: 'pending' });
    answers.set(`act_${100000 + a}`, acct({ statusCode: 3, balance: 12_000 }));

    const pass = await checkAllBilling(deps);

    expect(pass).toEqual({ checked: 2, problems: 1, couldNotCheck: 0 });
    expect(asked).toHaveLength(2); // only the two real, connected, non-churned clients were asked
    const alerts = listBillingAlerts();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ clientId: a, clientName: 'Unsettled Co', kind: 'billing', severity: 'error', code: 'unsettled' });
    expect(alerts[0].since).toBe(new Date(nowMs).toISOString());
    expect(billingAlertsByClient().has(b)).toBe(false);
    expect(billingMonitorSummary().monitored).toBe(2);
  });

  it('keeps "since" while the same problem persists, resets it for a different one, and clears when fixed', async () => {
    const id = metaClient('Flaky Card Co');
    const acctId = `act_${100000 + id}`;

    answers.set(acctId, acct({ statusCode: 9 })); // grace period
    await checkAllBilling(deps);
    const first = listBillingAlerts()[0];
    expect(first.code).toBe('grace_period');

    nowMs += hours(6);
    await checkAllBilling(deps);
    expect(listBillingAlerts()[0].since).toBe(first.since); // same problem → same start

    nowMs += hours(6);
    answers.set(acctId, acct({ statusCode: 3 })); // got worse
    await checkAllBilling(deps);
    const worse = listBillingAlerts()[0];
    expect(worse.code).toBe('unsettled');
    expect(worse.since).toBe(new Date(nowMs).toISOString());

    nowMs += hours(1);
    answers.set(acctId, acct({ statusCode: 1 })); // card fixed
    await checkAllBilling(deps);
    expect(listBillingAlerts()).toEqual([]);
    const row = getDb().prepare('SELECT kind, issue_since, last_ok_at FROM meta_account_state WHERE client_id = ?').get(id) as Record<string, string | null>;
    expect(row.kind).toBeNull();
    expect(row.issue_since).toBeNull();
    expect(row.last_ok_at).toBe(new Date(nowMs).toISOString());
  });

  it('one client failing does not stop the others', async () => {
    const bad = metaClient('Dead Token Co');
    const good = metaClient('Unsettled Co');
    answers.set(`act_${100000 + bad}`, new MetaApiError('token expired', 190, 400));
    answers.set(`act_${100000 + good}`, acct({ statusCode: 3 }));

    const pass = await checkAllBilling(deps);
    expect(pass).toMatchObject({ checked: 1, problems: 1, couldNotCheck: 1 });
    expect(billingAlertsByClient().has(good)).toBe(true);
    const failed = getDb().prepare('SELECT reachable, check_error, kind FROM meta_account_state WHERE client_id = ?').get(bad) as Record<string, unknown>;
    expect(failed).toMatchObject({ reachable: 0, kind: null });
    expect(String(failed.check_error)).not.toHaveLength(0);
  });

  it('not being able to ask Meta never clears a problem that was already known', async () => {
    const id = metaClient('Was Unsettled Co');
    const acctId = `act_${100000 + id}`;
    answers.set(acctId, acct({ statusCode: 3 }));
    await checkAllBilling(deps);
    expect(listBillingAlerts()).toHaveLength(1);

    nowMs += hours(1);
    answers.set(acctId, new MetaApiError('The access token has expired', 190, 400));
    await checkAllBilling(deps);

    const [alert] = listBillingAlerts();
    expect(alert).toMatchObject({ code: 'unsettled' }); // still flagged
    expect(alert.checkError).toBeTruthy(); //             …and says why it couldn't be refreshed
    expect(alert.checkedAt).toBe(new Date(nowMs).toISOString());
  });

  it('refuses an ad account id that is not an act_ id, without calling Meta', async () => {
    const id = metaClient('Typo Co', { account: '12345' });
    // normalizeAdAccountId turns digits into act_<digits>; a clearly malformed id stays malformed
    getDb().prepare('UPDATE clients SET meta_ad_account_id = ? WHERE id = ?').run('not an account!!', id);
    const pass = await checkAllBilling(deps);
    expect(pass.couldNotCheck).toBe(1);
    expect(asked).toHaveLength(0);
  });

  it('never stores or returns an access token', async () => {
    const id = metaClient('Secret Co');
    answers.set(`act_${100000 + id}`, acct({ statusCode: 3 }));
    await checkAllBilling(deps);
    const dump = JSON.stringify(getDb().prepare('SELECT * FROM meta_account_state').all())
      + JSON.stringify(listBillingAlerts())
      + JSON.stringify(getAlerts(admin))
      + JSON.stringify(getOverview(admin, 30));
    expect(dump).not.toContain(SECRET);
    expect(dump).not.toContain('access_token');
  });
});

describe('fetchMetaAccountBilling', () => {
  const graph = (handler: (url: string) => { status: number; body: unknown }) =>
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const r = handler(String(url));
      return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json' } });
    }));

  it('combines the status call with the money call', async () => {
    graph((url) => url.includes('fields=balance')
      ? { status: 200, body: { balance: '41250', amount_spent: '90000', spend_cap: '100000' } }
      : { status: 200, body: { name: 'Acme', account_status: 3, disable_reason: 0, currency: 'USD', timezone_name: 'America/New_York' } });
    const r = await fetchMetaAccountBilling('tok', 'act_1');
    expect(r).toEqual({ statusCode: 3, disableReason: 0, currency: 'USD', balance: 41_250, amountSpent: 90_000, spendCap: 100_000 });
  });

  it('still returns the status when the money fields are not readable with this token', async () => {
    graph((url) => url.includes('fields=balance')
      ? { status: 403, body: { error: { message: '(#200) Requires ads_management', code: 200 } } }
      : { status: 200, body: { account_status: 9, currency: 'USD' } });
    const r = await fetchMetaAccountBilling('tok', 'act_1');
    expect(r).toMatchObject({ statusCode: 9, balance: null, amountSpent: null, spendCap: null });
    expect(classifyAccount(r)).toMatchObject({ code: 'grace_period' });
  });

  it('propagates a failure of the status call itself (so the check is recorded as "could not ask")', async () => {
    graph(() => ({ status: 400, body: { error: { message: 'Invalid OAuth access token', code: 190 } } }));
    await expect(fetchMetaAccountBilling('tok', 'act_1')).rejects.toBeInstanceOf(MetaApiError);
  });
});

describe('the team sees it', () => {
  it('shows up as a flag on the Lead Tracker overview for that client only, and never for a churned one', async () => {
    const bad = metaClient('Unsettled Co');
    metaClient('Healthy Co');
    const gone = metaClient('Gone Co', { status: 'Churned' });
    getDb().prepare(
      `INSERT INTO meta_account_state (client_id, checked_at, reachable, kind, severity, code, headline, detail, issue_since)
       VALUES (?, ?, 1, 'billing', 'error', 'unsettled', 'Meta couldn''t collect payment', 'Fix the card.', ?)`,
    ).run(gone, new Date(nowMs).toISOString(), new Date(nowMs).toISOString());
    answers.set(`act_${100000 + bad}`, acct({ statusCode: 3, balance: 9_900 }));
    await checkAllBilling(deps);

    const rows = getOverview(admin, 30, nowMs).clients;
    const flagKeys = (name: string) => rows.find((c) => c.name === name)!.flags.map((f) => f.key);
    expect(flagKeys('Unsettled Co')).toContain('meta_billing');
    expect(flagKeys('Healthy Co')).not.toContain('meta_billing');
    expect(flagKeys('Gone Co')).toEqual([]);

    const flag = rows.find((c) => c.name === 'Unsettled Co')!.flags.find((f) => f.key === 'meta_billing')!;
    expect(flag.label).toBe('Meta billing');
    expect(flag.detail).toContain("couldn't collect payment");
    expect(flag.detail).toContain('$99.00 due');
    // it is the first thing listed — while it stands, the ads are off
    expect(rows.find((c) => c.name === 'Unsettled Co')!.flags[0].key).toBe('meta_billing');
  });

  it('a non-billing account problem is flagged as such', () => {
    const f = evaluateFlags({
      settings: { noRecentLeadsDays: 3, leadsWaitingMinutes: 5, resultsMissingDays: 7, targetContactPct: 40, targetBookingPct: 30, targetShowPct: 70, minSample: 5, standards: undefined as never, timezone: 'UTC', ghlAppBaseUrl: 'https://x.test' },
      funnel: { total: 0, mapped: 0, contact: { num: 0, den: 0, pct: null }, booking: { num: 0, den: 0, pct: null }, show: { num: 0, den: 0, pct: null }, close: { num: 0, den: 0, pct: null } },
      leadsInWindow: 0, leadsInRecentDays: 1, waitingCount: 0, oldestWaitingMinutes: null, resultsMissingCount: 0, oldestResultsMissingDays: null,
      sync: { status: 'ok', lastSyncAt: null, lastError: null, minutesSinceSuccess: 1 },
      mappingComplete: true, unmappedStages: 0, unmappedStageNames: [],
      metaAlert: { kind: 'account', severity: 'error', headline: 'Ad account disabled', detail: 'Check Account Quality.', since: '2026-10-12T10:00:00.000Z' },
      dateLaunched: null, nowIso: '2026-10-13T15:00:00.000Z', provisional: false,
    });
    expect(f.map((x) => x.key)).toEqual(['meta_account']);
    expect(f[0].detail).toContain('Since 2026-10-12');
  });

  it('getAlerts reports what is wrong, how many accounts are watched, and when they were last checked', async () => {
    const bad = metaClient('Unsettled Co');
    metaClient('Healthy Co');
    answers.set(`act_${100000 + bad}`, acct({ statusCode: 3 }));
    await checkAllBilling(deps);

    const r = getAlerts(admin, nowMs);
    expect(r.alerts.map((a) => a.clientName)).toEqual(['Unsettled Co']);
    expect(r.monitored).toBe(2);
    expect(r.lastCheckedAt).toBe(new Date(nowMs).toISOString());
    expect(r.viewer.level).toBe('admin');
  });

  it('sorts billing ahead of account problems, errors ahead of warnings, longest-standing first', async () => {
    const mk = (name: string, status: number, reason = 0) => {
      const id = metaClient(name);
      answers.set(`act_${100000 + id}`, acct({ statusCode: status, disableReason: reason }));
      return id;
    };
    mk('B warn grace', 9);
    nowMs += hours(1);
    mk('A account closed', 101);
    mk('C billing error', 3);
    await checkAllBilling(deps);
    // all three were first seen in the same pass, so the order is by kind then severity
    expect(listBillingAlerts().map((a) => a.clientName)).toEqual(['C billing error', 'B warn grace', 'A account closed']);
  });
});

describe('the background monitor', () => {
  it('runs a pass after its first delay, only starts once, and one pass cannot overlap another', async () => {
    const id = metaClient('Timer Co');
    answers.set(`act_${100000 + id}`, acct({ statusCode: 3 }));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    expect(startBillingMonitor({ firstDelayMs: 10, intervalMs: 60_000, deps })).toBe(true);
    expect(startBillingMonitor({ firstDelayMs: 10, intervalMs: 60_000, deps })).toBe(false);
    expect(listBillingAlerts()).toHaveLength(0); // nothing at start-up
    await new Promise((r) => setTimeout(r, 150));
    expect(listBillingAlerts()).toHaveLength(1);
    log.mockRestore();

    // A second pass requested while one is running is refused, not queued behind it.
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const slow: BillingDeps = { ...deps, fetchBilling: async (t, a) => { await gate; return deps.fetchBilling(t, a); } };
    const first = runBillingPass(slow);
    await new Promise((r) => setTimeout(r, 5));
    expect(billingRuntime().running).toBe(true);
    expect(await runBillingPass(slow)).toBeNull();
    release();
    expect(await first).not.toBeNull();
    expect(billingRuntime().running).toBe(false);
  });

  it('"Re-check now" asks Meta again, but at most once a minute', async () => {
    const id = metaClient('Recheck Co');
    answers.set(`act_${100000 + id}`, acct({ statusCode: 3 }));

    // Nothing has run yet: the first re-check goes to Meta and finds the problem.
    const first = await recheckAlerts(admin, deps);
    expect(asked).toHaveLength(1);
    expect(first.alerts).toHaveLength(1);

    // Asked again 10 seconds later: answered from what is stored, Meta not bothered.
    nowMs += 10_000;
    answers.set(`act_${100000 + id}`, acct({ statusCode: 1 })); // fixed in the meantime…
    const second = await recheckAlerts(admin, deps);
    expect(asked).toHaveLength(1);
    expect(second.alerts).toHaveLength(1); // …but we don't know yet

    // Past the minute it asks again and the flag clears.
    nowMs += 61_000;
    const third = await recheckAlerts(admin, deps);
    expect(asked).toHaveLength(2);
    expect(third.alerts).toEqual([]);
  });
});
