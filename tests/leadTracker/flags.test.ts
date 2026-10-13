import { describe, expect, it } from 'vitest';
import { FlagInput, STALE_SYNC_MINUTES, evaluateFlags } from '@/lib/leadTracker/flags';
import { Funnel, Rate } from '@/lib/leadTracker/rates';
import { DEFAULT_SETTINGS } from '@/lib/leadTracker/settings';

const NOW = '2026-10-10T18:00:00.000Z';

const r = (num: number, den: number): Rate => ({ num, den, pct: den > 0 ? (num / den) * 100 : null });

function funnel(over: Partial<Funnel> = {}): Funnel {
  return { total: 50, mapped: 50, contact: r(40, 50), booking: r(20, 40), show: r(15, 20), close: r(5, 15), ...over };
}

function input(over: Partial<FlagInput> = {}): FlagInput {
  return {
    settings: DEFAULT_SETTINGS,
    funnel: funnel(),
    leadsInWindow: 50,
    leadsInRecentDays: 5,
    waitingCount: 0,
    oldestWaitingMinutes: null,
    resultsMissingCount: 0,
    oldestResultsMissingDays: null,
    sync: { status: 'ok', lastSyncAt: NOW, lastError: null, minutesSinceSuccess: 2 },
    mappingComplete: true,
    unmappedStages: 0,
    unmappedStageNames: [],
    metaAlert: null,
    dateLaunched: '2026-01-01',
    nowIso: NOW,
    provisional: false,
    ...over,
  };
}

const keys = (i: FlagInput) => evaluateFlags(i).map((f) => f.key);

describe('evaluateFlags — healthy client', () => {
  it('raises nothing', () => {
    expect(evaluateFlags(input())).toEqual([]);
  });
});

describe('rate flags', () => {
  it('fire only when strictly below target', () => {
    // contact target 40%: 20/50 = 40% is exactly on target → no flag; 19/50 → flag
    expect(keys(input({ funnel: funnel({ contact: r(20, 50) }) }))).not.toContain('low_contact_rate');
    expect(keys(input({ funnel: funnel({ contact: r(19, 50) }) }))).toContain('low_contact_rate');
  });

  it('use each rate\'s own target (contact 40, booking 30, show 70)', () => {
    expect(keys(input({ funnel: funnel({ booking: r(11, 40) }) }))).toContain('low_booking_rate'); // 27.5% < 30
    expect(keys(input({ funnel: funnel({ booking: r(12, 40) }) }))).not.toContain('low_booking_rate'); // 30% exactly
    expect(keys(input({ funnel: funnel({ show: r(13, 20) }) }))).toContain('low_show_rate'); // 65% < 70
    expect(keys(input({ funnel: funnel({ show: r(14, 20) }) }))).not.toContain('low_show_rate'); // 70% exactly
  });

  it('need at least 10 leads in the window', () => {
    const bad = funnel({ contact: r(1, 9) });
    expect(keys(input({ leadsInWindow: 9, funnel: bad }))).not.toContain('low_contact_rate');
    expect(keys(input({ leadsInWindow: 10, funnel: funnel({ contact: r(1, 10) }) }))).toContain('low_contact_rate');
  });

  it('need the minimum sample in that rate\'s denominator', () => {
    // 1 of 2 shows is 50% — below target but too small a sample (default min 5)
    expect(keys(input({ funnel: funnel({ show: r(1, 2) }) }))).not.toContain('low_show_rate');
    expect(keys(input({ funnel: funnel({ show: r(2, 5) }) }))).toContain('low_show_rate');
    // minSample can be turned off
    expect(keys(input({ settings: { ...DEFAULT_SETTINGS, minSample: 1 }, funnel: funnel({ show: r(1, 2) }) }))).toContain('low_show_rate');
  });

  it('are never raised for an n/a rate', () => {
    const f = funnel({ show: r(0, 0) });
    expect(keys(input({ funnel: f }))).not.toContain('low_show_rate');
  });

  it('are suppressed while any stage is unmapped, and say so via Needs mapping', () => {
    const k = keys(input({ mappingComplete: false, unmappedStages: 2, unmappedStageNames: ['Attempt 1', 'Attempt 2'], funnel: funnel({ contact: r(1, 50) }) }));
    expect(k).toContain('needs_mapping');
    expect(k).not.toContain('low_contact_rate');
  });

  it('Needs mapping names the stages that still need a choice', () => {
    const f = evaluateFlags(input({ mappingComplete: false, unmappedStages: 3, unmappedStageNames: ['Attempt 1', 'Attempt 2', 'Attempt 3'] }))
      .find((x) => x.key === 'needs_mapping')!;
    expect(f.detail).toContain('"Attempt 1", "Attempt 2", "Attempt 3"');
    expect(f.detail).toMatch(/^3 GoHighLevel stages/);
  });

  it('Needs mapping does not run on when a pipeline has many unmapped stages', () => {
    const names = Array.from({ length: 9 }, (_, i) => `Stage ${i + 1}`);
    const f = evaluateFlags(input({ mappingComplete: false, unmappedStages: 9, unmappedStageNames: names }))
      .find((x) => x.key === 'needs_mapping')!;
    expect(f.detail).toContain('and 4 more');
    expect(f.detail).not.toContain('Stage 9');
  });

  it('carry a provisional caveat when the window predates tracking', () => {
    const flags = evaluateFlags(input({ provisional: true, funnel: funnel({ contact: r(1, 50) }) }));
    expect(flags.find((f) => f.key === 'low_contact_rate')?.detail).toMatch(/provisional/i);
  });
});

describe('No recent leads', () => {
  it('fires when nothing arrived in the configured days', () => {
    expect(keys(input({ leadsInRecentDays: 0 }))).toContain('no_recent_leads');
    expect(keys(input({ leadsInRecentDays: 1 }))).not.toContain('no_recent_leads');
  });

  it('is skipped for a client that launched inside the window', () => {
    // launched 2026-10-09 → only 1 day ago, window is 3
    expect(keys(input({ leadsInRecentDays: 0, dateLaunched: '2026-10-09' }))).not.toContain('no_recent_leads');
    // launched exactly 3+ days ago → eligible
    expect(keys(input({ leadsInRecentDays: 0, dateLaunched: '2026-10-05' }))).toContain('no_recent_leads');
  });

  it('is skipped when the client has never synced (no data is not "no leads")', () => {
    const sync = { status: 'never' as const, lastSyncAt: null, lastError: null, minutesSinceSuccess: null };
    const k = keys(input({ leadsInRecentDays: 0, sync }));
    expect(k).not.toContain('no_recent_leads');
    expect(k).toContain('sync_error');
  });
});

describe('Leads waiting / Results missing', () => {
  it('Leads waiting reports count and the longest wait', () => {
    const flags = evaluateFlags(input({ waitingCount: 3, oldestWaitingMinutes: 125 }));
    const f = flags.find((x) => x.key === 'leads_waiting');
    expect(f?.detail).toMatch(/3 new leads/);
    expect(f?.detail).toMatch(/5 minutes/);
  });

  it('Results missing fires for any lead stuck in Showed', () => {
    expect(keys(input({ resultsMissingCount: 1, oldestResultsMissingDays: 9 }))).toContain('results_missing');
    expect(keys(input({ resultsMissingCount: 0 }))).not.toContain('results_missing');
  });
});

describe('Sync error', () => {
  it('a failed sync reports the error', () => {
    const flags = evaluateFlags(input({ sync: { status: 'error', lastSyncAt: NOW, lastError: 'GHL returned 401', minutesSinceSuccess: 2 } }));
    expect(flags.find((f) => f.key === 'sync_error')?.detail).toMatch(/401/);
  });

  it('is stale strictly after 30 minutes', () => {
    const at = (m: number) => keys(input({ sync: { status: 'ok', lastSyncAt: NOW, lastError: null, minutesSinceSuccess: m } }));
    expect(at(STALE_SYNC_MINUTES)).not.toContain('sync_error');
    expect(at(STALE_SYNC_MINUTES + 0.1)).toContain('sync_error');
  });

  it('never-synced is flagged', () => {
    const flags = evaluateFlags(input({ sync: { status: 'never', lastSyncAt: null, lastError: null, minutesSinceSuccess: null } }));
    expect(flags.map((f) => f.label)).toContain('Never synced');
  });
});
