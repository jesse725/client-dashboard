import Database from 'better-sqlite3';
import path from 'path';
import bcrypt from 'bcryptjs';

const DB_PATH = process.env.DATABASE_PATH || path.join(process.cwd(), 'data', 'dashboard.db');

let db: Database.Database;

export function getDb(): Database.Database {
  if (!db) {
    const fs = require('fs');
    const dir = path.dirname(DB_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    db = new Database(DB_PATH);
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    initSchema(db);
  }
  return db;
}

function initSchema(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('admin','client')),
      client_id INTEGER,
      name TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS clients (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      slug TEXT UNIQUE NOT NULL,
      logo_url TEXT,
      ghl_api_key TEXT,
      ghl_location_id TEXT,
      ghl_pipeline_id TEXT,
      stage_leads TEXT,
      stage_unqualified TEXT,
      stage_phone TEXT,
      stage_inhome TEXT,
      retainer_price REAL DEFAULT 0,
      ad_spend REAL DEFAULT 0,
      contract_url TEXT,
      slack_url TEXT,
      start_date TEXT NOT NULL DEFAULT (date('now')),
      ghl_custom_fields TEXT,
      daily_ad_spend REAL DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS quotes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
      customer_name TEXT NOT NULL,
      value REAL NOT NULL DEFAULT 0,
      profit_margin REAL,
      quote_pdf_url TEXT,
      status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','closed','lost')),
      drive_url TEXT,
      notes TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS call_notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
      call_type TEXT NOT NULL CHECK(call_type IN ('sales','onboarding','launch','checkin')),
      call_date TEXT DEFAULT (date('now')),
      call_number INTEGER DEFAULT 1,
      fathom_summary TEXT,
      pain_points TEXT,
      goals TEXT,
      solutions_tried TEXT,
      issues_solutions TEXT DEFAULT '[]',
      problems_addressed TEXT,
      next_step_actions TEXT,
      problems_resolved TEXT,
      wins TEXT,
      client_sentiment TEXT,
      agency_action_items TEXT,
      client_action_items TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS sales_weekly (
      week_start TEXT PRIMARY KEY,
      ad_spend REAL DEFAULT 0,
      cash_collected REAL DEFAULT 0,
      total_ltv REAL DEFAULT 0,
      qualified_calls INTEGER DEFAULT 0,
      booked_ad INTEGER DEFAULT 0,
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS lead_dispositions (
      opp_id TEXT PRIMARY KEY,
      showed INTEGER,
      qualified INTEGER,
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS sync_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      started_at TEXT DEFAULT (datetime('now')),
      finished_at TEXT,
      status TEXT DEFAULT 'running' CHECK(status IN ('running','success','error')),
      locations_found INTEGER DEFAULT 0,
      clients_created INTEGER DEFAULT 0,
      clients_updated INTEGER DEFAULT 0,
      error_message TEXT
    );
  `);

  // "Billing access": an admin the owner has switched this on for may see and edit what clients pay
  // (the retainer) — which every other admin has stripped (lib/auth.ts, canManageBilling). Narrower on
  // purpose than the owner's own access, which also opens the Income Statement, Sales Tracker and Payroll.
  // Only the owner can change it (Admin Settings > Users); nobody has it until it is switched on.
  const userCols = (db.prepare("PRAGMA table_info(users)").all() as any[]).map((c: any) => c.name);
  if (!userCols.includes('billing_access')) db.exec('ALTER TABLE users ADD COLUMN billing_access INTEGER NOT NULL DEFAULT 0');

  // Migrations for quotes table
  const quoteCols = (db.prepare("PRAGMA table_info(quotes)").all() as any[]).map((c: any) => c.name);
  if (!quoteCols.includes('profit_margin')) db.exec('ALTER TABLE quotes ADD COLUMN profit_margin REAL');
  if (!quoteCols.includes('quote_pdf_url')) db.exec('ALTER TABLE quotes ADD COLUMN quote_pdf_url TEXT');

  // Migrations for sales_weekly table
  const salesWeeklyCols = (db.prepare("PRAGMA table_info(sales_weekly)").all() as any[]).map((c: any) => c.name);
  if (!salesWeeklyCols.includes('booked_ad')) db.exec('ALTER TABLE sales_weekly ADD COLUMN booked_ad INTEGER DEFAULT 0');

  // Migrations for call_notes table
  const callCols = (db.prepare("PRAGMA table_info(call_notes)").all() as any[]).map((c: any) => c.name);
  for (const col of ['problems_addressed','next_step_actions','problems_resolved','wins','client_sentiment','agency_action_items','client_action_items']) {
    if (!callCols.includes(col)) db.exec(`ALTER TABLE call_notes ADD COLUMN ${col} TEXT`);
  }

  // Migrations for existing databases
  const cols = db.prepare("PRAGMA table_info(clients)").all() as any[];
  const colNames = cols.map((c) => c.name);
  if (!colNames.includes('ghl_custom_fields')) {
    db.exec('ALTER TABLE clients ADD COLUMN ghl_custom_fields TEXT');
  }
  if (!colNames.includes('share_token')) {
    db.exec('ALTER TABLE clients ADD COLUMN share_token TEXT');
  }
  if (!colNames.includes('daily_ad_spend')) {
    db.exec('ALTER TABLE clients ADD COLUMN daily_ad_spend REAL DEFAULT 0');
  }
  if (!colNames.includes('meta_access_token')) {
    db.exec('ALTER TABLE clients ADD COLUMN meta_access_token TEXT');
  }
  if (!colNames.includes('meta_ad_account_id')) {
    db.exec('ALTER TABLE clients ADD COLUMN meta_ad_account_id TEXT');
  }
  if (!colNames.includes('next_checkin')) {
    db.exec('ALTER TABLE clients ADD COLUMN next_checkin TEXT');
  }
  if (!colNames.includes('stage_contacted')) {
    db.exec('ALTER TABLE clients ADD COLUMN stage_contacted TEXT');
  }
  if (!colNames.includes('date_launched')) {
    db.exec('ALTER TABLE clients ADD COLUMN date_launched TEXT');
  }
  if (!colNames.includes('date_billed')) {
    db.exec('ALTER TABLE clients ADD COLUMN date_billed TEXT');
  }
  if (!colNames.includes('rebilling_date')) {
    db.exec('ALTER TABLE clients ADD COLUMN rebilling_date TEXT');
  }
  // Google Forms onboarding fields
  if (!colNames.includes('contact_name')) {
    db.exec('ALTER TABLE clients ADD COLUMN contact_name TEXT');
  }
  if (!colNames.includes('contact_email')) {
    db.exec('ALTER TABLE clients ADD COLUMN contact_email TEXT');
  }
  if (!colNames.includes('contact_phone')) {
    db.exec('ALTER TABLE clients ADD COLUMN contact_phone TEXT');
  }
  if (!colNames.includes('address')) {
    db.exec('ALTER TABLE clients ADD COLUMN address TEXT');
  }
  if (!colNames.includes('ein')) {
    db.exec('ALTER TABLE clients ADD COLUMN ein TEXT');
  }
  if (!colNames.includes('target_locations')) {
    db.exec('ALTER TABLE clients ADD COLUMN target_locations TEXT');
  }
  // 'pending' = came from form, needs setup. 'active' = fully configured.
  if (!colNames.includes('onboard_status')) {
    db.exec("ALTER TABLE clients ADD COLUMN onboard_status TEXT NOT NULL DEFAULT 'active'");
  }
  if (!colNames.includes('client_status')) {
    db.exec("ALTER TABLE clients ADD COLUMN client_status TEXT NOT NULL DEFAULT 'Active'");
  }
  if (!colNames.includes('internal_notes')) {
    db.exec('ALTER TABLE clients ADD COLUMN internal_notes TEXT');
  }
  if (!colNames.includes('cached_leads')) {
    db.exec('ALTER TABLE clients ADD COLUMN cached_leads INTEGER DEFAULT 0');
  }
  if (!colNames.includes('cached_inhome')) {
    db.exec('ALTER TABLE clients ADD COLUMN cached_inhome INTEGER DEFAULT 0');
  }
  if (!colNames.includes('checkin_count')) {
    db.exec('ALTER TABLE clients ADD COLUMN checkin_count INTEGER DEFAULT 0');
  }
  // Which side of Client Success a client is on: 'av' (audio/video integrators — in-home
  // estimates) or 'alf' (assisted living / memory care — tours). See lib/side.ts. Every
  // client that exists today is AV, which is what the default gives them.
  if (!colNames.includes('vertical')) {
    db.exec("ALTER TABLE clients ADD COLUMN vertical TEXT NOT NULL DEFAULT 'av'");
  }
  if (!colNames.includes('testimonial_collected')) {
    db.exec('ALTER TABLE clients ADD COLUMN testimonial_collected INTEGER DEFAULT 0');
  }
  if (!colNames.includes('ad_account_url')) {
    db.exec('ALTER TABLE clients ADD COLUMN ad_account_url TEXT');
  }
  // Edit Client has referenced this since it was written (form state includes
  // `website_url`) but no column, PATCH field, or input for it ever existed —
  // the field silently did nothing. The onboarding form collects it too.
  if (!colNames.includes('website_url')) {
    db.exec('ALTER TABLE clients ADD COLUMN website_url TEXT');
  }
  // Durable "months confirmed paid" — client_status (the kanban stage) has no
  // history, so once a card moves to Churned the "Month 3" information is
  // gone. This is set (never reset) whenever client_status is written as
  // "Month N" (app/api/admin/overview/route.ts's PATCH), and left alone on
  // every other transition — including Churned — so LTV (retainer_price ×
  // months_paid) survives a client churning instead of dropping to 0.
  if (!colNames.includes('months_paid')) {
    db.exec('ALTER TABLE clients ADD COLUMN months_paid INTEGER NOT NULL DEFAULT 0');
    // Backfill clients already sitting at a Month-N stage, so existing
    // clients don't show $0 LTV until their card is next dragged. SQLite's
    // numeric CAST stops at the first non-digit, so 'Month 3+' -> 3.
    db.exec(`
      UPDATE clients SET months_paid = CAST(substr(client_status, 7) AS INTEGER)
      WHERE client_status GLOB 'Month [0-9]*'
    `);
  }
  // When a client's status is set to exactly 'Churned', set to today's date;
  // cleared back to NULL if ever moved off Churned. Paired with start_date,
  // these are the only two anchors churn/retention rate are computed from
  // (see lib/income.ts) — no month-by-month snapshot history exists anywhere
  // in this app, so this is deliberately the minimum needed to make "churn
  // rate for month X" answerable without one.
  if (!colNames.includes('churned_at')) {
    db.exec('ALTER TABLE clients ADD COLUMN churned_at TEXT');
    // One-time backfill for clients already churned: dated "today" since the
    // real churn date isn't recoverable. Real, disclosed limitation — their
    // churn will land in whatever month this migration runs in, not when
    // they actually left. Every churn from here forward is dated exactly.
    db.exec(`UPDATE clients SET churned_at = date('now') WHERE client_status = 'Churned'`);
  }

  // Geocoded client addresses for the Client Tracker's area map — one row per
  // client, kept out of the clients table (which is SELECT *-ed all over). `address`
  // is the exact text that was looked up, so an edited address is spotted by
  // comparing it to clients.address; no hook is needed in the several places
  // (Edit Client, onboarding, the Google Form webhook) that can change it.
  db.exec(`
    CREATE TABLE IF NOT EXISTS client_locations (
      client_id INTEGER PRIMARY KEY REFERENCES clients(id) ON DELETE CASCADE,
      address TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('ok','not_found','error')),
      lat REAL,
      lng REAL,
      match TEXT,
      approximate INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      checked_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  // Last good answer from Meta per (client, question) — see lib/metaCache.ts. Lets
  // a rate limit or timeout show the previous real figure, marked stale, rather than
  // the page falling back to an estimate that looks like live data.
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta_cache (
      key TEXT PRIMARY KEY,
      payload TEXT NOT NULL,
      fetched_at INTEGER NOT NULL
    );
  `);

  // The live (GoHighLevel + Meta) figures on each Client Success row, as last
  // computed — see lib/overviewLive.ts. Kept so the page can show them at once and
  // refresh behind it, instead of waiting on both APIs for every client on every
  // open. config_fp is a hash of what the figures were computed FROM (keys, ids,
  // stage mapping, spend settings): when any of it is edited the kept row is
  // ignored rather than shown.
  db.exec(`
    CREATE TABLE IF NOT EXISTS overview_live_cache (
      client_id   INTEGER PRIMARY KEY REFERENCES clients(id) ON DELETE CASCADE,
      config_fp   TEXT NOT NULL,
      payload     TEXT NOT NULL,
      computed_at INTEGER NOT NULL
    );
  `);

  // Latest Meta ad-account BILLING state per client, written by the background
  // monitor in lib/metaBilling.ts (and read by the Lead Tracker flags, the team
  // portal and Client Success). One row per client. kind/severity are NULL while
  // the account is healthy. issue_since keeps the first time the SAME problem was
  // seen, so "since Tuesday" survives re-checks; when Meta can't be asked (a
  // dead token, say) the previous finding is kept and check_error says why.
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta_account_state (
      client_id INTEGER PRIMARY KEY REFERENCES clients(id) ON DELETE CASCADE,
      checked_at TEXT NOT NULL,
      reachable INTEGER NOT NULL DEFAULT 1,
      account_status INTEGER,
      disable_reason INTEGER,
      currency TEXT,
      kind TEXT,
      severity TEXT,
      code TEXT,
      headline TEXT,
      detail TEXT,
      issue_since TEXT,
      last_ok_at TEXT,
      check_error TEXT
    );
  `);

  // Lead Tracker — a read-only mirror of every client's GoHighLevel pipeline.
  // Deliberately NOT columns on `clients`: that table is SELECT *-ed and returned
  // whole by several routes (some of them to the client's own session), so
  // anything tracker-related stored there could reach a client. Every query
  // against these tables goes through lib/leadTracker/repo.ts, behind an
  // actor-level access check (lib/leadTracker/store.ts). Timestamps here are
  // normalised ISO-8601 UTC strings (…T…Z), never datetime('now'), so values
  // from GHL and values the tracker generates compare correctly as text.
  // The stage columns below are deliberately NOT constrained to a fixed list of
  // values: the stage vocabulary grows with the agency's process (it already
  // has once — see lib/leadTracker/stages.ts), and SQLite can only change a
  // CHECK by rebuilding the table. Values are validated in code instead
  // (isStageKey, at every place a session can write one).
  db.exec(`
    -- One row per client: sync bookkeeping. ghl_location_id / ghl_pipeline_id
    -- record what the mirror was built FROM, so re-pointing a client at another
    -- pipeline is detected and resets its mirror instead of mixing two.
    CREATE TABLE IF NOT EXISTS tracker_client_state (
      client_id INTEGER PRIMARY KEY REFERENCES clients(id) ON DELETE CASCADE,
      ghl_location_id TEXT,
      ghl_pipeline_id TEXT,
      scope_since TEXT,
      first_sync_at TEXT,
      last_attempt_at TEXT,
      last_sync_at TEXT,
      sync_status TEXT NOT NULL DEFAULT 'never' CHECK(sync_status IN ('never','running','ok','error')),
      sync_error TEXT,
      sync_warning TEXT,
      stages_fetched_at TEXT
    );

    -- A client's GHL stages and what each one means in the tracker's 10-stage
    -- vocabulary. canonical_stage NULL = unmapped; suggested_stage is only ever a
    -- suggestion and is never applied until an admin confirms it.
    CREATE TABLE IF NOT EXISTS tracker_stage_map (
      client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
      ghl_stage_id TEXT NOT NULL,
      ghl_stage_name TEXT NOT NULL,
      position INTEGER,
      canonical_stage TEXT,
      suggested_stage TEXT,
      confirmed_at TEXT,
      confirmed_by TEXT,
      active INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (client_id, ghl_stage_id)
    );

    -- Contact NAME only — never a phone number or email address.
    CREATE TABLE IF NOT EXISTS tracker_leads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
      ghl_opportunity_id TEXT NOT NULL,
      ghl_contact_id TEXT,
      contact_name TEXT NOT NULL,
      source TEXT,
      ghl_stage_id TEXT,
      ghl_stage_name TEXT,
      ghl_status TEXT,
      ghl_stage_changed_at TEXT,
      current_stage TEXT,
      created_at TEXT NOT NULL,
      stage_changed_at TEXT NOT NULL,
      appointment_at TEXT,
      appointment_checked_at TEXT,
      reached_order INTEGER NOT NULL DEFAULT 0,
      callback_due_at TEXT,
      first_seen_at TEXT NOT NULL,
      missed_syncs INTEGER NOT NULL DEFAULT 0,
      removed_at TEXT,
      updated_at TEXT NOT NULL,
      UNIQUE (client_id, ghl_opportunity_id)
    );
    CREATE INDEX IF NOT EXISTS idx_tracker_leads_client_stage ON tracker_leads(client_id, current_stage);
    CREATE INDEX IF NOT EXISTS idx_tracker_leads_client_created ON tracker_leads(client_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_tracker_leads_stage_changed ON tracker_leads(current_stage, stage_changed_at);

    -- Append-only history: one row per canonical stage change. The raw GHL stage
    -- ids are kept so the history can be re-read through a corrected mapping.
    CREATE TABLE IF NOT EXISTS tracker_lead_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lead_id INTEGER NOT NULL REFERENCES tracker_leads(id) ON DELETE CASCADE,
      from_stage TEXT,
      to_stage TEXT NOT NULL,
      from_ghl_stage_id TEXT,
      to_ghl_stage_id TEXT,
      occurred_at TEXT NOT NULL,
      detected_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_tracker_events_lead ON tracker_lead_events(lead_id, occurred_at);
    CREATE TRIGGER IF NOT EXISTS tracker_lead_events_append_only
      BEFORE UPDATE ON tracker_lead_events
      BEGIN SELECT RAISE(ABORT, 'tracker_lead_events is append-only'); END;

    -- Single row. Columns are NULL until an admin saves a value; NULL means "use
    -- the default in lib/leadTracker/settings.ts", so the defaults live in one place.
    CREATE TABLE IF NOT EXISTS tracker_settings (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      no_recent_leads_days INTEGER,
      leads_waiting_minutes INTEGER,
      results_missing_days INTEGER,
      target_contact_pct REAL,
      target_booking_pct REAL,
      target_show_pct REAL,
      min_sample INTEGER,
      standards_json TEXT,
      timezone TEXT,
      ghl_app_base_url TEXT,
      updated_at TEXT,
      updated_by TEXT
    );

    CREATE TABLE IF NOT EXISTS tracker_sync_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
      trigger TEXT NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      status TEXT NOT NULL DEFAULT 'running' CHECK(status IN ('running','ok','error')),
      fetched INTEGER NOT NULL DEFAULT 0,
      created INTEGER NOT NULL DEFAULT 0,
      updated INTEGER NOT NULL DEFAULT 0,
      stage_changes INTEGER NOT NULL DEFAULT 0,
      warning TEXT,
      error TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_tracker_runs_client ON tracker_sync_runs(client_id, started_at);
  `);

  // Access for AI agents (e.g. Viktor) through /api/agent — see lib/agent. A key is created by the
  // owner, kept only as a SHA-256 hash, can be revoked at once, and every change made with it is
  // recorded in agent_audit. Keys are revoked, never deleted, so the history keeps its names.
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_keys (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      key_hash TEXT NOT NULL UNIQUE,
      key_prefix TEXT NOT NULL,
      billing_access INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      created_by TEXT NOT NULL,
      last_used_at TEXT,
      revoked_at TEXT,
      revoked_by TEXT
    );
    CREATE TABLE IF NOT EXISTS agent_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at TEXT NOT NULL,
      key_id INTEGER NOT NULL REFERENCES agent_keys(id),
      key_name TEXT NOT NULL,
      client_id INTEGER,
      client_name TEXT,
      resource TEXT NOT NULL,
      changes TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_agent_audit_at ON agent_audit(at);
  `);

  // Issues & Solutions table
  db.exec(`
    CREATE TABLE IF NOT EXISTS issues_solutions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
      date TEXT NOT NULL DEFAULT (date('now')),
      issue TEXT NOT NULL,
      solution TEXT,
      status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','resolved')),
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);

  // Income & Earnings tables
  db.exec(`
    CREATE TABLE IF NOT EXISTS startup_funds (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      allocated REAL NOT NULL DEFAULT 0,
      notes TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS expense_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      category TEXT NOT NULL CHECK(category IN ('subscription','payroll','other')),
      monthly_amount REAL NOT NULL DEFAULT 0,
      next_review_date TEXT,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS expense_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      category TEXT NOT NULL CHECK(category IN ('other','startup_fund')),
      fund_id INTEGER REFERENCES startup_funds(id) ON DELETE SET NULL,
      amount REAL NOT NULL DEFAULT 0,
      date TEXT NOT NULL DEFAULT (date('now')),
      notes TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );

    -- Per-month override for a recurring item's amount. A month with no row here
    -- carries forward the most recent prior month's value (or the item's base
    -- monthly_amount if it's never been set) — editing one month never touches
    -- another.
    CREATE TABLE IF NOT EXISTS expense_monthly_values (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id INTEGER NOT NULL REFERENCES expense_items(id) ON DELETE CASCADE,
      month TEXT NOT NULL,
      amount REAL NOT NULL DEFAULT 0,
      UNIQUE(item_id, month)
    );

    -- Manual override for a month's Revenue or Ad Spend, when the live
    -- Whop/Meta figure is missing, wrong, or just not trusted for that month.
    -- A month with no row here uses the live-fetched value.
    CREATE TABLE IF NOT EXISTS income_monthly_overrides (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      month TEXT NOT NULL,
      field TEXT NOT NULL CHECK(field IN ('revenue','adSpend','payroll','totalOperatingExpenses')),
      amount REAL NOT NULL DEFAULT 0,
      UNIQUE(month, field)
    );

    -- Payroll: employees log in directly against this table by email (same
    -- pattern as the clients table — no users-table row needed), so setting
    -- active to 0 both hides them from admin lists and blocks their login.
    CREATE TABLE IF NOT EXISTS employees (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      role TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      base_amount_per_period REAL NOT NULL DEFAULT 0,
      per_client_fee REAL NOT NULL DEFAULT 0,
      revenue_share_pct REAL NOT NULL DEFAULT 0,
      hourly_bonus_rate REAL NOT NULL DEFAULT 0,
      hourly_bonus_threshold_minutes INTEGER NOT NULL DEFAULT 60,
      notes TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );

    -- One row per employee per payout date. base_amount is a SNAPSHOT of
    -- base_amount_per_period at the moment the period was first created, so
    -- editing an employee's rate later never rewrites payroll history.
    CREATE TABLE IF NOT EXISTS pay_periods (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
      period_start TEXT NOT NULL,
      period_end TEXT NOT NULL,
      payout_date TEXT NOT NULL,
      base_amount REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','paid')),
      paid_at TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(employee_id, payout_date)
    );

    -- totalAmount is deliberately NOT stored — always base_amount + SUM(amount)
    -- computed at read time, so it can never drift from its line items.
    CREATE TABLE IF NOT EXISTS pay_period_bonuses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pay_period_id INTEGER NOT NULL REFERENCES pay_periods(id) ON DELETE CASCADE,
      description TEXT NOT NULL,
      amount REAL NOT NULL DEFAULT 0,
      added_by TEXT,
      added_at TEXT DEFAULT (datetime('now'))
    );

    -- One row per actual payment event, kept even if the period is later
    -- un-marked-paid — a genuine ledger rather than a single overwritable
    -- status flag, so "was this ever paid, how, and when" is never lost.
    CREATE TABLE IF NOT EXISTS payment_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pay_period_id INTEGER NOT NULL REFERENCES pay_periods(id) ON DELETE CASCADE,
      amount REAL NOT NULL,
      method TEXT NOT NULL DEFAULT 'bank_transfer',
      reference TEXT,
      notes TEXT,
      paid_at TEXT NOT NULL DEFAULT (date('now')),
      recorded_by TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );

    -- Per-employee client roster for role-specific recurring/bonus pay tied
    -- to real clients (e.g. a CSM's onboarding+launch bonus and ongoing
    -- management fee). References the same clients table every other part
    -- of the app uses, so there's one client roster to pick from, not a
    -- second freeform copy of it.
    CREATE TABLE IF NOT EXISTS employee_client_tracking (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
      client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
      launched_at TEXT,
      active INTEGER NOT NULL DEFAULT 1,
      -- NULL = use the employee's own flat rate; set = this specific client
      -- pays something different. bonus_override stands in for whichever
      -- one-time amount applies (Mo's onboard+launch bonus, or Bolu's flat
      -- per-account fee); fee_override is Mo-mode's recurring monthly piece.
      bonus_override REAL,
      fee_override REAL,
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(employee_id, client_id)
    );

    -- Media Buyer Activity Log: a permanent record of what the buyer saw and
    -- did for each client, 3x/week. activity_log_metric_snapshots is written
    -- exactly once (when a client is added to the log) and never touched
    -- again by anything, locked or not — that's the whole immutability
    -- guarantee, not a flag that could be bypassed later.
    CREATE TABLE IF NOT EXISTS activity_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER REFERENCES employees(id),
      media_buyer_name TEXT NOT NULL,
      log_date TEXT NOT NULL,
      day_of_week TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','submitted')),
      started_at TEXT DEFAULT (datetime('now')),
      submitted_at TEXT,
      overall_performance TEXT,
      biggest_priorities TEXT,
      creative_testing_plan TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(employee_id, log_date)
    );

    -- client_id is SET NULL (not CASCADE) on client deletion — a client being
    -- removed from the live roster must never erase historical log entries;
    -- client_name is the permanent record of who this was.
    CREATE TABLE IF NOT EXISTS activity_log_clients (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      activity_log_id INTEGER NOT NULL REFERENCES activity_logs(id) ON DELETE CASCADE,
      client_id INTEGER REFERENCES clients(id) ON DELETE SET NULL,
      client_name TEXT NOT NULL,
      review_status TEXT NOT NULL DEFAULT 'in_progress' CHECK(review_status IN ('in_progress','locked','skipped')),
      campaign_health TEXT CHECK(campaign_health IN ('healthy','needs_attention','action_required')),
      observation TEXT,
      skip_reason TEXT,
      snapshot_taken_at TEXT,
      locked_at TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(activity_log_id, client_id)
    );

    CREATE TABLE IF NOT EXISTS activity_log_metric_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      activity_log_client_id INTEGER NOT NULL REFERENCES activity_log_clients(id) ON DELETE CASCADE,
      window_days INTEGER NOT NULL,
      spend REAL NOT NULL DEFAULT 0,
      leads INTEGER NOT NULL DEFAULT 0,
      cpl REAL,
      appointments INTEGER NOT NULL DEFAULT 0,
      cost_per_appointment REAL,
      booking_rate REAL,
      ctr REAL,
      cpc REAL,
      cpm REAL,
      frequency REAL,
      UNIQUE(activity_log_client_id, window_days)
    );

    CREATE TABLE IF NOT EXISTS activity_log_actions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      activity_log_client_id INTEGER NOT NULL REFERENCES activity_log_clients(id) ON DELETE CASCADE,
      action_type TEXT NOT NULL,
      action_taken TEXT NOT NULL,
      reason TEXT,
      expected_result TEXT,
      follow_up_date TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );

    -- Every admin unlock of an already-locked client review is recorded here
    -- permanently — the unlock itself is never silent, even though it isn't
    -- shown inline in the log.
    CREATE TABLE IF NOT EXISTS activity_log_unlock_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      activity_log_client_id INTEGER NOT NULL REFERENCES activity_log_clients(id) ON DELETE CASCADE,
      unlocked_by TEXT NOT NULL,
      unlocked_at TEXT DEFAULT (datetime('now')),
      reason TEXT
    );
  `);

  // Migrations for employees table — must run after the block above, since
  // that's where the table itself is first created.
  const employeeCols = (db.prepare("PRAGMA table_info(employees)").all() as any[]).map((c: any) => c.name);
  if (!employeeCols.includes('payment_method')) db.exec("ALTER TABLE employees ADD COLUMN payment_method TEXT NOT NULL DEFAULT 'bank_transfer'");
  if (!employeeCols.includes('agreement_url')) db.exec('ALTER TABLE employees ADD COLUMN agreement_url TEXT');
  // Who's assigned to own this employee's payroll card — a plain display
  // name (an admin's or another staff member's), not a hard FK, since the
  // picker sources from two different tables (users + employees).
  if (!employeeCols.includes('assigned_to')) db.exec('ALTER TABLE employees ADD COLUMN assigned_to TEXT');
  // Per-client bonus/fee rates for the client-tracking feature (see
  // employee_client_tracking + lib/clientManagement.ts) — editable per
  // employee like the other pay-structure fields, rather than hardcoded, so
  // a second employee with a similar role can have different rates.
  // Default 0, not Mo's actual rate — these two fields only apply to a CSM-
  // style role; defaulting them to Mo's own numbers would hand every OTHER
  // employee an onboarding+launch bonus and management fee they don't have.
  // seedPayrollData sets Mo's row explicitly; the correction below fixes any
  // database that already ran this migration with the old (wrong) default.
  if (!employeeCols.includes('client_onboard_launch_bonus')) db.exec('ALTER TABLE employees ADD COLUMN client_onboard_launch_bonus REAL NOT NULL DEFAULT 0');
  if (!employeeCols.includes('client_management_monthly_fee')) db.exec('ALTER TABLE employees ADD COLUMN client_management_monthly_fee REAL NOT NULL DEFAULT 0');
  // Free-text "what this person actually does" — the Internals Hub's own
  // field, distinct from `role` (a short title) and `notes` (payroll-specific
  // caveats like unverified seed figures).
  if (!employeeCols.includes('responsibilities')) db.exec('ALTER TABLE employees ADD COLUMN responsibilities TEXT');
  // Lets an employee log in through their EXISTING Team/Admin account
  // (email+password against `users`) instead of needing a separate
  // email-only employee login — pick which user account this employee
  // record belongs to, and that user's session carries this employeeId
  // alongside whatever role they already have. See lib/auth.ts.
  if (!employeeCols.includes('linked_user_id')) db.exec('ALTER TABLE employees ADD COLUMN linked_user_id INTEGER REFERENCES users(id)');

  // Migrations for employee_client_tracking — per-client overrides on top of
  // the employee's own flat rate. Must run after the block above, since
  // that's where this table is first created.
  const trackingCols = (db.prepare("PRAGMA table_info(employee_client_tracking)").all() as any[]).map((c: any) => c.name);
  if (!trackingCols.includes('bonus_override')) db.exec('ALTER TABLE employee_client_tracking ADD COLUMN bonus_override REAL');
  if (!trackingCols.includes('fee_override')) db.exec('ALTER TABLE employee_client_tracking ADD COLUMN fee_override REAL');
  // The date this client churned, for pay purposes (YYYY-MM-DD). Blank = follow the
  // client's own status in Client Success (clients.churned_at); a date here overrides
  // that. From the month of this date on, no monthly management fee is paid for the
  // client — see lib/clientManagement.ts.
  if (!trackingCols.includes('churned_at')) db.exec('ALTER TABLE employee_client_tracking ADD COLUMN churned_at TEXT');

  // A payout line that is removed is only MARKED removed, never deleted, when the
  // system wrote it: syncClientManagementPay recreates any fee that is missing, so a
  // plainly deleted automatic line came straight back on the next page load — which
  // is why removing one "didn't stick". The row stays (so the sync still sees it and
  // leaves it alone), is left out of every total, and can be restored.
  const bonusCols = (db.prepare("PRAGMA table_info(pay_period_bonuses)").all() as { name: string }[]).map((c) => c.name);
  if (!bonusCols.includes('voided_at')) db.exec('ALTER TABLE pay_period_bonuses ADD COLUMN voided_at TEXT');
  if (!bonusCols.includes('voided_by')) db.exec('ALTER TABLE pay_period_bonuses ADD COLUMN voided_by TEXT');
  // Editing a line's amount no longer overwrites who ADDED it (added_by = 'system' is how
  // an automatic line is told apart from a hand-typed one); the edit is recorded here.
  if (!bonusCols.includes('edited_by')) db.exec('ALTER TABLE pay_period_bonuses ADD COLUMN edited_by TEXT');
  if (!bonusCols.includes('edited_at')) db.exec('ALTER TABLE pay_period_bonuses ADD COLUMN edited_at TEXT');

  // One-time correction: an earlier migration defaulted the two columns
  // above to Mo's own 100/150 for every existing row, not just his. Zero it
  // back out for anyone who (a) isn't the CSM and (b) still has that exact
  // untouched combination — safe because no UI ever exposed a way to
  // deliberately set a non-CSM employee to that same pair of numbers before
  // now, so this can only be the stale default, never a real edit.
  db.exec(`
    UPDATE employees SET client_onboard_launch_bonus = 0, client_management_monthly_fee = 0
    WHERE role != 'CSM' AND client_onboard_launch_bonus = 100 AND client_management_monthly_fee = 150
  `);

  // income_monthly_overrides.field's CHECK constraint originally only allowed
  // ('revenue','adSpend') — widening it to also allow manual monthly Payroll
  // and Total Operating Expenses overrides needs a real table rebuild, since
  // SQLite has no ALTER TABLE for a CHECK constraint. Guarded by inspecting
  // the table's own stored SQL so this only runs once, ever.
  const overridesSql = (db.prepare(
    `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'income_monthly_overrides'`
  ).get() as any)?.sql ?? '';
  if (overridesSql && !overridesSql.includes('payroll')) {
    db.exec(`
      ALTER TABLE income_monthly_overrides RENAME TO income_monthly_overrides_old;
      CREATE TABLE income_monthly_overrides (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        month TEXT NOT NULL,
        field TEXT NOT NULL CHECK(field IN ('revenue','adSpend','payroll','totalOperatingExpenses')),
        amount REAL NOT NULL DEFAULT 0,
        UNIQUE(month, field)
      );
      INSERT INTO income_monthly_overrides (id, month, field, amount)
        SELECT id, month, field, amount FROM income_monthly_overrides_old;
      DROP TABLE income_monthly_overrides_old;
    `);
  }

  seedPayrollData(db);
  seedIncomeData(db);

  // Seed agency GHL settings
  db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('agency_ghl_location_id', 'NqZup9jK9NOBs8GDIyuX')").run();
  db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('agency_ghl_pipeline_id', 'hDObd2e6pmi108UBHi15')").run();

  // Upsert Juan's client login
  const juanClient = db.prepare(
    `SELECT id FROM clients WHERE LOWER(contact_email) = 'juancarlo502@yahoo.com' OR LOWER(name) LIKE '%juan%' ORDER BY id LIMIT 1`
  ).get() as any;
  if (juanClient) {
    const juanEmail = 'juancarlo502@yahoo.com';
    const juanHash = bcrypt.hashSync(juanEmail, 10);
    const juanUser = db.prepare("SELECT id FROM users WHERE email = ?").get(juanEmail) as any;
    if (!juanUser) {
      db.prepare("INSERT INTO users (email, password_hash, role, client_id, name) VALUES (?, ?, 'client', ?, 'Juan')").run(juanEmail, juanHash, juanClient.id);
    } else {
      db.prepare("UPDATE users SET client_id = ?, role = 'client', password_hash = ? WHERE email = ?").run(juanClient.id, juanHash, juanEmail);
    }
  }

  // Upsert primary admin account
  const primaryAdmin = db.prepare("SELECT id FROM users WHERE email = 'jesse@merovamedia.com'").get();
  const primaryHash = bcrypt.hashSync('Merova88*', 10);
  if (!primaryAdmin) {
    db.prepare('INSERT INTO users (email, password_hash, role, name) VALUES (?, ?, ?, ?)').run(
      'jesse@merovamedia.com', primaryHash, 'admin', 'Jesse'
    );
  } else {
    db.prepare('UPDATE users SET password_hash = ?, role = ?, name = ? WHERE email = ?').run(
      primaryHash, 'admin', 'Jesse', 'jesse@merovamedia.com'
    );
  }
}

// One-time seed of the starter payroll roster. Figures are unverified against
// signed contracts — flagged both here and in each employee's notes field so
// the warning surfaces in the UI itself, not just in chat. Only runs if the
// table is still empty, so it never overwrites real edits.
function seedPayrollData(db: Database.Database) {
  const count = (db.prepare('SELECT COUNT(*) AS c FROM employees').get() as any).c;
  if (count > 0) return;

  const UNVERIFIED = '⚠️ Seed figure from a planning conversation — confirm against the signed contract before relying on this for real payroll.';
  const roster: { name: string; role: string; email: string; base: number; perClientFee?: number; revSharePct?: number; onboardLaunchBonus?: number; managementFee?: number; notes?: string }[] = [
    { name: 'Vojtech', role: 'Media Buyer', email: 'vojtech@example.invalid', base: 400 },
    {
      name: 'Mo', role: 'CSM', email: 'mo@example.invalid', base: 75, revSharePct: 5,
      onboardLaunchBonus: 100, managementFee: 150,
      notes: '5% revenue share applies after a 3-month client renewal; also gets a ~$90 one-time renewal bonus. Neither is a fixed per-period amount — log both as bonus items in the period actually earned.',
    },
    { name: 'Bolu', role: 'Onboarding VA / A2P', email: 'bolu@example.invalid', base: 150, perClientFee: 50 },
    { name: 'Renz', role: 'Automations / GHL', email: 'renz@example.invalid', base: 175 },
    { name: 'Mea', role: 'Creative / Design', email: 'mea@example.invalid', base: 100 },
    { name: 'Appointment Setter', role: 'Speed-to-lead / calls', email: 'appointmentsetter@example.invalid', base: 250 },
  ];

  const insert = db.prepare(`
    INSERT INTO employees (
      name, role, email, base_amount_per_period, per_client_fee, revenue_share_pct,
      client_onboard_launch_bonus, client_management_monthly_fee, notes
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const e of roster) {
    const notes = [UNVERIFIED, e.notes].filter(Boolean).join(' ');
    insert.run(e.name, e.role, e.email, e.base, e.perClientFee ?? 0, e.revSharePct ?? 0, e.onboardLaunchBonus ?? 0, e.managementFee ?? 0, notes);
  }
}

// One-time seed from the Merova Media Income Tracker spreadsheet (cycle start Jul-2026).
// Only runs if the tables are still empty, so it never overwrites real edits.
function seedIncomeData(db: Database.Database) {
  const itemCount = (db.prepare('SELECT COUNT(*) AS c FROM expense_items').get() as any).c;
  if (itemCount === 0) {
    const subscriptions: [string, number][] = [
      ['GHL Base Sub', 297], ['ChatGPT', 25], ['Google Workspace', 25], ['Canva', 21],
      ['Slack', 12], ['GHL Messaging & Phone', 60], ['Loom', 22], ['Claude', 25],
      ['Kling', 30], ['Notion', 12], ['Teleprompter', 19],
    ];
    const payroll: [string, number][] = [
      ['B2B 1 Editor (Paki)', 220], ['B2B 2 Editor', 250], ['B2C Creator', 185],
      ['Ops Guy', 600], ['Media Buyer', 400], ['CSM', 0],
    ];
    const insert = db.prepare("INSERT INTO expense_items (name, category, monthly_amount) VALUES (?, ?, ?)");
    for (const [name, amount] of subscriptions) insert.run(name, 'subscription', amount);
    for (const [name, amount] of payroll) insert.run(name, 'payroll', amount);
  }
}
