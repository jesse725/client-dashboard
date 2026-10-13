// Shapes the tracker's API returns. Types only — safe to import from client
// components (nothing here pulls in server code).

import type { Flag } from './flags';
import type { Standard, TrackerSettings } from './settings';
import type { StageKey } from './stages';

export type StageCounts = Record<StageKey | 'unmapped', number>;

export interface RateDto {
  num: number;
  den: number;
  // null = n/a (no denominator)
  pct: number | null;
}

export type ViewerLevel = 'admin' | 'team';

export interface OverviewClient {
  clientId: number;
  name: string;
  clientStatus: string;
  churned: boolean;
  // Leads created inside the window.
  leads: number;
  byStage: StageCounts;
  rates: { contact: RateDto; booking: RateDto; show: RateDto; close: RateDto };
  // The window reaches back before tracking began for this client.
  provisional: boolean;
  syncStatus: 'never' | 'running' | 'ok' | 'error';
  syncError: string | null;
  syncWarning: string | null;
  lastSyncAt: string | null;
  minutesSinceSuccess: number | null;
  mappingComplete: boolean;
  unmappedStages: number;
  totalStages: number;
  // Open leads currently waiting on a first call / on the client's result.
  waitingCount: number;
  resultsMissingCount: number;
  flags: Flag[];
}

export interface OverviewResponse {
  viewer: { level: ViewerLevel };
  asOf: string;
  windowDays: number;
  clients: OverviewClient[];
  // Minutes since any client last synced successfully (null = never). Lets the
  // UI offer a catch-up when the background timer seems not to be running.
  minutesSinceAnySync: number | null;
  syncRunning: boolean;
  thresholds: {
    noRecentLeadsDays: number;
    leadsWaitingMinutes: number;
    resultsMissingDays: number;
    targetContactPct: number;
    targetBookingPct: number;
    targetShowPct: number;
    minSample: number;
  };
}

export interface LeadDto {
  id: number;
  clientId: number;
  clientName: string;
  contactName: string;
  // null = Unmapped
  stage: StageKey | null;
  ghlStageName: string | null;
  ghlStatus: string | null;
  // When the lead entered its current GoHighLevel stage (may be a later point
  // than stageChangedAt when several GHL stages share one tracker stage).
  ghlStageChangedAt: string | null;
  source: string | null;
  createdAt: string;
  stageChangedAt: string;
  appointmentAt: string | null;
  callbackDueAt: string | null;
  // Past its call-back standard as of the client's last sync, and still open.
  overdue: boolean;
  // Minutes past the standard (0 when not overdue).
  overdueMinutes: number;
  ghlUrl: string | null;
}

export interface LeadsPage {
  viewer: { level: ViewerLevel };
  asOf: string;
  total: number;
  page: number;
  pageSize: number;
  rows: LeadDto[];
  // Counts per stage under every filter except the stage filter itself.
  stageSummary: StageCounts;
  sources: string[];
  hasNoSource: boolean;
  // Every client, for the filter dropdown.
  clients: { id: number; name: string }[];
}

export interface LeadHistoryItem {
  from: StageKey | null;
  to: StageKey;
  occurredAt: string;
  detectedAt: string;
}

export interface LeadDetail extends LeadDto {
  history: LeadHistoryItem[];
  standard: Standard | null;
  firstSeenAt: string;
}

export interface MappingStage {
  ghlStageId: string;
  name: string;
  position: number | null;
  canonicalStage: StageKey | null;
  suggestedStage: StageKey | null;
  confirmed: boolean;
  confirmedBy: string | null;
  active: boolean;
  leadCount: number;
}

export interface MappingResponse {
  client: { id: number; name: string };
  stages: MappingStage[];
  complete: boolean;
  unmapped: number;
  syncStatus: 'never' | 'running' | 'ok' | 'error';
  syncError: string | null;
  lastSyncAt: string | null;
  // Other clients whose pipeline has exactly these stage names.
  identicalClients: { id: number; name: string }[];
}

export interface ReconcileRow {
  stageId: string;
  name: string;
  ghlAll: number;
  ghlInScope: number;
  tracker: number;
  // tracker − ghlInScope
  difference: number;
}

export interface ReconcileResponse {
  client: { id: number; name: string };
  fetchedAt: string;
  lastSyncAt: string | null;
  scopeSince: string;
  rows: ReconcileRow[];
  totals: { ghlAll: number; ghlInScope: number; tracker: number; difference: number };
}

export interface SyncResultDto {
  clientId: number;
  clientName: string;
  status: 'ok' | 'error';
  fetched: number;
  created: number;
  updated: number;
  stageChanges: number;
  warning: string | null;
  error: string | null;
  finishedAt: string;
  reused: boolean;
}

export type SettingsResponse = TrackerSettings;

export interface BillingAlertDto {
  clientId: number;
  clientName: string;
  // billing = a payment / spending-limit problem; account = disabled, under review, closed…
  kind: 'billing' | 'account';
  severity: 'error' | 'warn';
  headline: string;
  detail: string;
  // When this same problem was first seen.
  since: string | null;
  checkedAt: string;
  // Meta couldn't be asked last time, so this is the last known state.
  checkError: string | null;
}

export interface AlertsResponse {
  viewer: { level: ViewerLevel };
  asOf: string;
  alerts: BillingAlertDto[];
  // Clients whose Meta ad account is being watched, and when the last check ran.
  monitored: number;
  lastCheckedAt: string | null;
}

// ── One-click setup of every client ─────────────────────────────────────────
export interface SetupGroup {
  // Clients whose situation is identical (a shared pipeline template means most are).
  clients: { id: number; name: string }[];
  // Stages that would be mapped, and to what — straight from the suggestions.
  willMap: { stage: string; as: string }[];
  // Stages with no suggestion: a person has to choose.
  needsChoice: string[];
}

export interface SetupPreview {
  groups: SetupGroup[];
  clientsToSetUp: number;
  stagesToMap: number;
  stagesNeedingChoice: number;
  // Clients with no stage list yet (never synced, or no GoHighLevel pipeline).
  noStagesYet: { id: number; name: string }[];
}

export interface SetupResult {
  mapped: { clientId: number; clientName: string; stages: number }[];
  needsChoice: { clientId: number; clientName: string; stages: string[] }[];
  errors: { clientId: number; clientName: string; error: string }[];
  // A pass over every client's leads was started.
  syncStarted: boolean;
}
