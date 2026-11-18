// Meta ad-account BILLING monitor.
//
// Until now a failed payment on a client's ad account was only noticed if an
// admin happened to open the Meta Health tab and press "check" — and only admins
// can open it. This watches every client's account in the background, keeps the
// latest answer in meta_account_state, and the rest of the app (Lead Tracker
// flags, the media buyer's and CSM's portal, Client Success, the Activity Log)
// just reads that.
//
//   • classifyAccount()  — pure: Meta's status / reason / balance / spend cap →
//                          "is there a problem, and what is it, in plain words"
//   • checkAllBilling()  — asks Meta (concurrency-limited, one client's failure
//                          never stops the others) and records the answers
//   • startBillingMonitor() — the 30-minute timer, started from instrumentation.ts
//
// Nothing here ever stores or returns an access token.

import { getDb } from './db';
import { mapLimit } from './leadTracker/pool';
import type { Side } from './side';
import {
  MetaAccountBilling, MetaApiError, cleanMetaToken, fetchMetaAccountBilling, looksLikeAdAccountId,
  metaErrorMessage, normalizeAdAccountId,
} from './meta';

export type BillingKind = 'billing' | 'account';
export type BillingSeverity = 'error' | 'warn';

export interface BillingFinding {
  kind: BillingKind;
  severity: BillingSeverity;
  // Stable machine code — "the same problem" means "the same code".
  code: string;
  headline: string;
  detail: string;
}

// disable_reason values, from Meta's Ad Account reference.
const DISABLE_REASON: Record<number, string> = {
  1: 'ads integrity policy', 2: 'IP review', 3: 'payment risk', 4: 'gray account shut down', 5: 'ads AFC review',
  6: 'business integrity review', 7: 'permanently closed', 8: 'unused reseller account', 9: 'unused account',
  10: 'umbrella account', 11: 'business manager integrity policy', 12: 'misrepresented ad account',
  13: 'AOAB deshare legal entity', 14: 'CTX threat review', 15: 'compromised ad account',
};

const ZERO_DECIMAL = new Set(['JPY', 'KRW', 'VND', 'CLP', 'ISK', 'UGX', 'XAF', 'XOF', 'PYG', 'RWF']);

// Meta reports money in the currency's minor unit.
export function formatMinorUnits(minor: number, currency: string | null | undefined): string {
  const cur = (currency || 'USD').toUpperCase();
  const major = ZERO_DECIMAL.has(cur) ? minor : minor / 100;
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: cur, maximumFractionDigits: ZERO_DECIMAL.has(cur) ? 0 : 2 }).format(major);
  } catch {
    return `${major.toFixed(2)} ${cur}`;
  }
}

const FIX_CARD = 'The client needs to fix it in Meta Ads Manager → Billing & payments (update the card, or pay the balance).';

export function classifyAccount(a: MetaAccountBilling): BillingFinding | null {
  const code = a.statusCode;
  if (code === null) return null; // Meta didn't say — unknown is not a problem
  const due = a.balance !== null && a.balance > 0 ? ` (${formatMinorUnits(a.balance, a.currency)} due)` : '';

  switch (code) {
    case 1:
    case 201: {
      // Active — but an exhausted spending limit stops delivery just the same.
      if (a.spendCap !== null && a.spendCap > 0 && a.amountSpent !== null && a.amountSpent >= a.spendCap) {
        return {
          kind: 'billing', severity: 'error', code: 'spend_cap',
          headline: 'Account spending limit reached',
          detail: `The ad account has spent ${formatMinorUnits(a.amountSpent, a.currency)} of its ${formatMinorUnits(a.spendCap, a.currency)} spending limit, so ads stop delivering until the limit is raised or reset (Ads Manager → Billing → Account spending limit).`,
        };
      }
      return null;
    }
    case 3:
      return {
        kind: 'billing', severity: 'error', code: 'unsettled',
        headline: "Meta couldn't collect payment",
        detail: `The ad account has an unpaid balance${due} that Meta couldn't charge, so ads typically stop delivering until it is paid. ${FIX_CARD}`,
      };
    case 9:
      return {
        kind: 'billing', severity: 'warn', code: 'grace_period',
        headline: 'Payment problem — grace period',
        detail: `Meta has this account in a payment grace period${due} — usually a failed payment with a little time to fix it before ads stop (it can also follow a closure request). ${FIX_CARD}`,
      };
    case 8:
      return {
        kind: 'billing', severity: 'warn', code: 'pending_settlement',
        headline: 'Payment settlement pending',
        detail: `Meta is still settling a payment on this account${due}, and delivery can be limited until it clears. If it is still like this in a day or two, check Billing in Ads Manager.`,
      };
    case 2: {
      const reason = a.disableReason ? DISABLE_REASON[a.disableReason] ?? `reason ${a.disableReason}` : null;
      if (a.disableReason === 3) {
        return {
          kind: 'billing', severity: 'error', code: 'payment_risk',
          headline: 'Ad account disabled for payment risk',
          detail: `Meta disabled the ad account because of a payment-risk review (disable reason: ${reason}). Ads are off until it is resolved in Ads Manager → Account Quality — the client usually has to verify or replace the payment method.`,
        };
      }
      return {
        kind: 'account', severity: 'error', code: 'disabled',
        headline: 'Ad account disabled',
        detail: `Meta has disabled this ad account${reason ? ` (disable reason: ${reason})` : ''}, so ads are off. This is an account/policy issue, not billing — check Ads Manager → Account Quality.`,
      };
    }
    case 7:
      return {
        kind: 'account', severity: 'warn', code: 'risk_review',
        headline: 'Ad account under risk review',
        detail: 'Meta has this account in a risk review; delivery can be paused until it finishes. Check Ads Manager → Account Quality.',
      };
    case 100:
      return {
        kind: 'account', severity: 'warn', code: 'pending_closure',
        headline: 'Ad account pending closure',
        detail: 'Meta lists this ad account as pending closure. If that is not intended, check Ads Manager → Account Quality straight away.',
      };
    case 101:
    case 202:
      return {
        kind: 'account', severity: 'error', code: 'closed',
        headline: 'Ad account closed',
        detail: 'This ad account is closed, so no ads can run on it. A new ad account has to be connected under Edit Client.',
      };
    default:
      return {
        kind: 'account', severity: 'warn', code: 'unknown_status',
        headline: `Ad account reports an unrecognised status (${code})`,
        detail: 'Meta returned a status this dashboard does not know. Check the account in Ads Manager → Account Quality.',
      };
  }
}

// ── Stored state ─────────────────────────────────────────────────────────────
export interface BillingAlert {
  clientId: number;
  clientName: string;
  kind: BillingKind;
  severity: BillingSeverity;
  code: string;
  headline: string;
  detail: string;
  // When this same problem was first seen.
  since: string | null;
  checkedAt: string;
  // Set when Meta couldn't be asked last time (the finding above is then the last known one).
  checkError: string | null;
}

interface StateRow {
  client_id: number;
  checked_at: string;
  kind: string | null;
  severity: string | null;
  code: string | null;
  headline: string | null;
  detail: string | null;
  issue_since: string | null;
  last_ok_at: string | null;
}

function readState(clientId: number): StateRow | undefined {
  return getDb().prepare(
    `SELECT client_id, checked_at, kind, severity, code, headline, detail, issue_since, last_ok_at
     FROM meta_account_state WHERE client_id = ?`,
  ).get(clientId) as StateRow | undefined;
}

// Record one successful answer from Meta.
function recordAnswer(clientId: number, account: MetaAccountBilling, finding: BillingFinding | null, nowIso: string): void {
  const prev = readState(clientId);
  const since = finding ? (prev && prev.code === finding.code && prev.issue_since ? prev.issue_since : nowIso) : null;
  const lastOk = finding ? prev?.last_ok_at ?? null : nowIso;
  getDb().prepare(
    `INSERT INTO meta_account_state (client_id, checked_at, reachable, account_status, disable_reason, currency,
       kind, severity, code, headline, detail, issue_since, last_ok_at, check_error)
     VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
     ON CONFLICT(client_id) DO UPDATE SET
       checked_at = excluded.checked_at, reachable = 1, account_status = excluded.account_status,
       disable_reason = excluded.disable_reason, currency = excluded.currency, kind = excluded.kind,
       severity = excluded.severity, code = excluded.code, headline = excluded.headline, detail = excluded.detail,
       issue_since = excluded.issue_since, last_ok_at = excluded.last_ok_at, check_error = NULL`,
  ).run(
    clientId, nowIso, account.statusCode, account.disableReason, account.currency,
    finding?.kind ?? null, finding?.severity ?? null, finding?.code ?? null, finding?.headline ?? null,
    finding?.detail ?? null, since, lastOk,
  );
}

// Meta couldn't be asked. Not knowing is not "healthy": keep whatever was last
// known and say why it couldn't be refreshed.
function recordFailure(clientId: number, message: string, nowIso: string): void {
  const prev = readState(clientId);
  if (prev) {
    getDb().prepare('UPDATE meta_account_state SET checked_at = ?, reachable = 0, check_error = ? WHERE client_id = ?').run(nowIso, message, clientId);
  } else {
    getDb().prepare(
      `INSERT INTO meta_account_state (client_id, checked_at, reachable, check_error) VALUES (?, ?, 0, ?)`,
    ).run(clientId, nowIso, message);
  }
}

// side: only that side's clients (AV or ALF — see lib/side.ts); omitted = everyone.
export function listBillingAlerts(side?: Side): BillingAlert[] {
  const rows = getDb().prepare(
    `SELECT s.client_id, c.name AS client_name, s.kind, s.severity, s.code, s.headline, s.detail,
            s.issue_since, s.checked_at, s.check_error
     FROM meta_account_state s JOIN clients c ON c.id = s.client_id
     WHERE s.kind IS NOT NULL AND c.onboard_status != 'pending' AND c.client_status != 'Churned'${side ? ' AND c.vertical = ?' : ''}`,
  ).all(...(side ? [side] : [])) as {
    client_id: number; client_name: string; kind: BillingKind; severity: BillingSeverity; code: string;
    headline: string; detail: string; issue_since: string | null; checked_at: string; check_error: string | null;
  }[];

  const sev = (s: BillingSeverity) => (s === 'error' ? 0 : 1);
  const kind = (k: BillingKind) => (k === 'billing' ? 0 : 1);
  return rows
    .map((r): BillingAlert => ({
      clientId: r.client_id, clientName: r.client_name, kind: r.kind, severity: r.severity, code: r.code,
      headline: r.headline, detail: r.detail, since: r.issue_since, checkedAt: r.checked_at, checkError: r.check_error,
    }))
    // Billing before policy, errors before warnings, longest-standing first.
    .sort((a, b) => kind(a.kind) - kind(b.kind) || sev(a.severity) - sev(b.severity)
      || (a.since ?? '').localeCompare(b.since ?? '') || a.clientName.localeCompare(b.clientName));
}

export function billingAlertsByClient(): Map<number, BillingAlert> {
  return new Map(listBillingAlerts().map((a) => [a.clientId, a]));
}

export function billingMonitorSummary(side?: Side): { monitored: number; lastCheckedAt: string | null } {
  const r = getDb().prepare(
    `SELECT COUNT(*) AS n, MAX(s.checked_at) AS last
     FROM meta_account_state s JOIN clients c ON c.id = s.client_id
     WHERE c.onboard_status != 'pending' AND c.client_status != 'Churned'${side ? ' AND c.vertical = ?' : ''}`,
  ).get(...(side ? [side] : [])) as { n: number; last: string | null };
  return { monitored: r.n, lastCheckedAt: r.last };
}

// ── Checking ─────────────────────────────────────────────────────────────────
export interface BillingDeps {
  fetchBilling: (token: string, adAccountId: string) => Promise<MetaAccountBilling>;
  now: () => number;
}

export const defaultBillingDeps: BillingDeps = { fetchBilling: fetchMetaAccountBilling, now: Date.now };

export interface BillingPass {
  checked: number;
  problems: number;
  couldNotCheck: number;
}

interface Target { id: number; token: string; account: string }

function targets(onlyClientId?: number): Target[] {
  // Explicit columns: this row carries the client's Meta token.
  const rows = getDb().prepare(
    `SELECT id, meta_access_token, meta_ad_account_id FROM clients
     WHERE onboard_status != 'pending' AND client_status != 'Churned'
       AND COALESCE(meta_access_token, '') != '' AND COALESCE(meta_ad_account_id, '') != ''
       ${onlyClientId !== undefined ? 'AND id = ?' : ''}
     ORDER BY id`,
  ).all(...(onlyClientId !== undefined ? [onlyClientId] : [])) as { id: number; meta_access_token: string; meta_ad_account_id: string }[];
  return rows.map((r) => ({ id: r.id, token: cleanMetaToken(r.meta_access_token), account: normalizeAdAccountId(r.meta_ad_account_id) }));
}

// Why Meta couldn't be asked, in words a person can act on.
function describeFailure(e: unknown): string {
  if (e instanceof MetaApiError) return metaErrorMessage(e);
  return e instanceof Error ? e.message.slice(0, 200) : 'Meta did not answer.';
}

export async function checkAllBilling(
  deps: BillingDeps = defaultBillingDeps,
  opts: { onlyClientId?: number; concurrency?: number } = {},
): Promise<BillingPass> {
  const list = targets(opts.onlyClientId);
  const out: BillingPass = { checked: 0, problems: 0, couldNotCheck: 0 };

  // One client failing must never stop the rest — each is its own try/catch.
  await mapLimit(list, opts.concurrency ?? 3, async (t) => {
    const nowIso = new Date(deps.now()).toISOString();
    if (!looksLikeAdAccountId(t.account)) {
      recordFailure(t.id, `The ad account ID "${t.account}" doesn't look right — it should be "act_" followed by digits.`, nowIso);
      out.couldNotCheck++;
      return;
    }
    try {
      const account = await deps.fetchBilling(t.token, t.account);
      const finding = classifyAccount(account);
      recordAnswer(t.id, account, finding, nowIso);
      out.checked++;
      if (finding) out.problems++;
    } catch (e) {
      recordFailure(t.id, describeFailure(e), nowIso);
      out.couldNotCheck++;
    }
  });
  return out;
}

// ── Background timer ─────────────────────────────────────────────────────────
// Same shape as the Lead Tracker's scheduler, for the same reasons: a recursive
// setTimeout so a slow pass can't overlap the next, unref'd so it never keeps a
// process alive, and its state on globalThis because instrumentation.ts and the
// route handlers are separate bundles that may each hold their own copy of this
// module.
export const BILLING_INTERVAL_MS = 30 * 60_000;
export const BILLING_FIRST_DELAY_MS = 90_000;

interface MonitorRuntime {
  started: boolean;
  running: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  lastPassAt: number | null;
}

const RT_KEY = Symbol.for('merova.metaBilling.runtime');

export function billingRuntime(): MonitorRuntime {
  const g = globalThis as unknown as Record<symbol, MonitorRuntime | undefined>;
  let rt = g[RT_KEY];
  if (!rt) {
    rt = { started: false, running: false, timer: null, lastPassAt: null };
    g[RT_KEY] = rt;
  }
  return rt;
}

// One pass over every client. Returns false (doing nothing) if one is already running.
export async function runBillingPass(deps: BillingDeps = defaultBillingDeps): Promise<BillingPass | null> {
  const rt = billingRuntime();
  if (rt.running) return null;
  rt.running = true;
  try {
    const pass = await checkAllBilling(deps);
    rt.lastPassAt = deps.now();
    return pass;
  } catch (e) {
    console.error(`[metaBilling] pass failed: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  } finally {
    rt.running = false;
  }
}

export function startBillingMonitor(opts: { firstDelayMs?: number; intervalMs?: number; deps?: BillingDeps } = {}): boolean {
  const rt = billingRuntime();
  if (rt.started) return false;
  rt.started = true;

  const interval = opts.intervalMs ?? BILLING_INTERVAL_MS;
  const schedule = (delay: number) => {
    if (!rt.started) return;
    const t = setTimeout(async () => {
      try {
        await runBillingPass(opts.deps);
      } finally {
        schedule(interval);
      }
    }, delay);
    if (typeof t === 'object' && t && 'unref' in t) (t as { unref: () => void }).unref();
    rt.timer = t;
  };
  schedule(opts.firstDelayMs ?? BILLING_FIRST_DELAY_MS);
  console.log(`[metaBilling] monitor scheduled (first pass in ${Math.round((opts.firstDelayMs ?? BILLING_FIRST_DELAY_MS) / 1000)}s, then every ${Math.round(interval / 60_000)} min)`);
  return true;
}

export function stopBillingMonitor(): void {
  const rt = billingRuntime();
  rt.started = false;
  if (rt.timer) clearTimeout(rt.timer);
  rt.timer = null;
  rt.running = false;
}
