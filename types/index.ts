export interface Client {
  id: number;
  name: string;
  slug: string;
  // Which side of Client Success this client is on — 'av' or 'alf' (see lib/side.ts).
  // Optional only so older fixtures still type-check; anything but 'alf' means AV.
  vertical?: 'av' | 'alf';
  logo_url: string | null;
  ghl_api_key: string | null;
  ghl_location_id: string | null;
  ghl_pipeline_id: string | null;
  stage_leads: string | null;
  stage_contacted: string | null;
  stage_unqualified: string | null;
  stage_phone: string | null;
  stage_inhome: string | null;
  retainer_price: number | null; // null when masked from an admin without billing access (lib/auth.ts, canManageBilling)
  // Sent to admins only: may THIS admin see and edit the retainer (the owner, or an admin the owner gave billing access)
  can_edit_retainer?: boolean;
  ad_spend: number;
  contract_url: string | null;
  ad_account_url: string | null;
  website_url: string | null;
  slack_url: string | null;
  start_date: string;
  ghl_custom_fields: string | null;
  daily_ad_spend: number;
  meta_access_token: string | null;
  meta_ad_account_id: string | null;
  next_checkin: string | null;
  date_launched: string | null;
  date_billed: string | null;
  rebilling_date: string | null;
  share_token: string | null;
  cached_leads: number;
  cached_inhome: number;
  // How many months of retainer this client has confirmed paid — set when
  // client_status (the Tracker's kanban stage) is moved to "Month N", and
  // otherwise left alone (including on Churned), so LTV survives churn.
  months_paid: number;
  // Set the moment client_status becomes exactly 'Churned'; cleared if moved
  // off it. Paired with start_date, the only two anchors churn/retention
  // rate are computed from — see lib/income.ts.
  churned_at: string | null;
  created_at: string;
}

export interface Quote {
  id: number;
  client_id: number;
  customer_name: string;
  value: number;
  status: 'open' | 'closed' | 'lost';
  drive_url: string | null;
  notes: string | null;
  created_at: string;
}

export interface User {
  id: number;
  email: string;
  password_hash: string;
  role: 'admin' | 'client' | 'employee';
  client_id: number | null;
  name: string;
}

export type PaymentMethod = 'bank_transfer' | 'wise' | 'paypal' | 'check' | 'other';

export interface Employee {
  id: number;
  name: string;
  role: string; // job title, e.g. "Media Buyer"
  email: string;
  active: number; // 0/1 — also gates login, same convention as clients.onboard_status
  base_amount_per_period: number;
  per_client_fee: number;
  revenue_share_pct: number;
  hourly_bonus_rate: number;
  hourly_bonus_threshold_minutes: number;
  payment_method: PaymentMethod;
  agreement_url: string | null; // link to the signed employment agreement (Drive/Dropbox/etc.)
  assigned_to: string | null; // display name of the admin/staff member who owns this employee's payroll card
  client_onboard_launch_bonus: number; // one-time bonus once a tracked client has a launch date logged (onboarding + launch calls done)
  client_management_monthly_fee: number; // recurring monthly fee per active tracked client, starting the first paycheck 30+ days after launch
  responsibilities: string | null; // free-text "what this person actually does" — shown on the Internals Hub
  linked_user_id: number | null; // users.id — lets them log in via their Team/Admin account instead of a separate employee email
  notes: string | null;
  created_at: string;
}

// One row per (employee, client) pair being tracked for role-specific
// client bonus/fee pay (e.g. a CSM's onboarding+launch bonus and ongoing
// management fee) — see lib/clientManagement.ts.
export interface EmployeeClientTracking {
  id: number;
  employee_id: number;
  client_id: number;
  launched_at: string | null; // YYYY-MM-DD — the one date to log; onboarding + launch calls are done as of this date
  active: number; // 0/1 — still being managed; gates further monthly-fee accrual, not past fees already paid
  bonus_override: number | null; // NULL = use the employee's flat rate for this client's one-time amount
  fee_override: number | null; // NULL = use the employee's flat rate for this client's recurring monthly fee
  churned_at: string | null; // YYYY-MM-DD — when this client churned, for pay purposes; NULL = follow Client Success's own status
  created_at: string;
}

export interface PayPeriodBonus {
  id: number;
  pay_period_id: number;
  description: string;
  amount: number;
  added_by: string | null;
  added_at: string;
  voided_at: string | null; // set when the line was removed: it stays on file but counts for nothing
  voided_by: string | null;
  edited_by: string | null; // who last changed this line's amount/description (added_by stays who created it)
  edited_at: string | null;
}

// One row per actual payment made — kept even if the period is later
// un-marked-paid, so the history is never lost, just no longer "current."
export interface PaymentRecord {
  id: number;
  pay_period_id: number;
  amount: number;
  method: PaymentMethod;
  reference: string | null;
  notes: string | null;
  paid_at: string;
  recorded_by: string | null;
  created_at: string;
}

export interface PayPeriod {
  id: number;
  employee_id: number;
  period_start: string;
  period_end: string;
  payout_date: string;
  base_amount: number;
  status: 'pending' | 'paid';
  paid_at: string | null;
  created_at: string;
}

export interface PayPeriodWithTotal extends PayPeriod {
  bonusItems: PayPeriodBonus[]; // live lines only — removed ones are left out here and in the total
  voidedItems?: PayPeriodBonus[]; // removed lines; only filled in for the admin views, never the employee's own
  paymentRecords: PaymentRecord[];
  totalAmount: number; // base_amount + sum(bonusItems) — always computed, never stored
}

export interface GHLStageCount {
  stageId: string;
  stageName: string;
  count: number;
}

export interface PipelineStats {
  leads: number;
  contacted: number;
  unqualified: number;
  phone: number;
  inhome: number;
  // currently sitting in a "no-show" stage — a subset of `phone`. On the ALF side, where `phone`
  // and `inhome` both hold the number of tours, it is the tours sitting in a No-Show or
  // Rescheduled stage.
  noShow: number;
}

export interface DashboardMetrics {
  client: Client;
  pipeline: PipelineStats;
  quotes: Quote[];
  monthsWorked: number;
  totalRevenue: number;
  closedDeals: number;
  roi: number;
  cac: number;
  roas: number;
}

// One client on the Client Tracker's area map (see app/api/admin/client-map).
export type MapStatus = 'ok' | 'pending' | 'no_address' | 'not_found' | 'error';

export interface MapClient {
  id: number;
  company: string; // clients.name — the business name
  contact: string | null; // the person
  address: string | null;
  status: MapStatus;
  lat: number | null;
  lng: number | null;
  match: string | null; // what the geocoder says it found, so a wrong match is easy to spot
  approximate: boolean; // city-level rather than street-level
  message: string | null; // why it isn't on the map
}
