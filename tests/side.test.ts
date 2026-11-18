import { describe, expect, it } from 'vitest';
import { computeStageBreakdown, stageImpliesTourBooked, stageIsTourNotCompleted } from '@/lib/ghl';
import { ALF_STAGE_LABELS, STAGE_KEYS, STAGE_LABELS, STAGE_SHORT, stageLabelsFor, stageShortFor } from '@/lib/leadTracker/stages';
import { suggestByName, suggestStages } from '@/lib/leadTracker/suggest';
import { SIDES, SIDE_LABEL, SIDE_PATH, WORDS, detectTourStage, isSide, parseSide, sideOf } from '@/lib/side';

// The two sides of Client Success: which side a client is on, what each side calls
// things, and — the one real difference — how an ALF (assisted living) facility's
// appointment, the tour, is counted where AV counts in-home estimates.

describe('sides', () => {
  it('are AV and ALF, each with its own page', () => {
    expect(SIDES).toEqual(['av', 'alf']);
    expect(SIDE_LABEL).toEqual({ av: 'AV', alf: 'ALF' });
    expect(SIDE_PATH).toEqual({ av: '/admin/tracker', alf: '/admin/tracker/alf' });
  });

  it('treat anything that is not exactly "alf" as AV — every client that existed before the column is AV', () => {
    expect(sideOf({ vertical: 'alf' })).toBe('alf');
    expect(sideOf({ vertical: 'av' })).toBe('av');
    expect(sideOf({})).toBe('av');
    expect(sideOf({ vertical: null })).toBe('av');
    expect(sideOf({ vertical: 'ALF' })).toBe('av');
    expect(sideOf(null)).toBe('av');
    expect(sideOf(undefined)).toBe('av');
  });

  it('parse a ?side= value strictly, so "no filter" and "a side" are never confused', () => {
    expect(parseSide('av')).toBe('av');
    expect(parseSide('alf')).toBe('alf');
    expect(parseSide('both')).toBeNull();
    expect(parseSide('')).toBeNull();
    expect(parseSide(null)).toBeNull();
    expect(parseSide(undefined)).toBeNull();
    expect(isSide('alf') && !isSide('ALF') && !isSide(1)).toBe(true);
  });

  it('keep AV\'s words exactly what the dashboard has always said, and give ALF tours', () => {
    expect(WORDS.av.appointments).toBe('Appointments');
    expect(WORDS.av.shows).toBe('Shows');
    expect(WORDS.av.costPer).toBe('Cost/Appointment');
    expect(WORDS.av.costPerBooked).toBe('Cost / In-Home');
    expect(WORDS.av.booked).toBe('In-Home Booked');
    expect(WORDS.av.bookedStage).toBe('Booked In-Home');
    expect(WORDS.alf.appointments).toBe('Tours Booked');
    expect(WORDS.alf.shows).toBe('Tours Completed');
    expect(WORDS.alf.costPer).toBe('Cost/Tour');
    expect(WORDS.alf.costPerBooked).toBe('Cost / Tour');
    expect(WORDS.alf.bookedStage).toBe('Booked Tour');
  });
});

describe('detectTourStage — which of a facility\'s stages is "tour booked"', () => {
  const stages = (...names: string[]) => names.map((name, i) => ({ id: `s${i}`, name }));

  it('prefers a stage that says the tour is booked', () => {
    expect(detectTourStage(stages('New Lead', 'Contacted', 'Tour Booked', 'Toured', 'Moved In'))).toBe('s2');
    expect(detectTourStage(stages('New Lead', 'Tour Scheduled', 'Tour Completed'))).toBe('s1');
    expect(detectTourStage(stages('New Lead', 'Schedule Tour', 'Toured'))).toBe('s1');
    // the booking stage wins even when an after-the-tour stage comes first in the pipeline
    expect(detectTourStage(stages('Tour No-Show', 'Tour Booked'))).toBe('s1');
  });

  it('falls back to the first "Tour…" stage that is not an after-the-tour one', () => {
    expect(detectTourStage(stages('New Lead', 'Tour', 'Tour Completed'))).toBe('s1');
    expect(detectTourStage(stages('New Lead', 'Tour Completed', 'Tour No-Show', 'Post-Tour Follow Up'))).toBeNull();
  });

  it('does not take a stage that says there was no tour for one', () => {
    expect(detectTourStage(stages('New Lead', 'No Tour - Not Interested', 'Never Toured'))).toBeNull();
    expect(detectTourStage(stages('Lost - Tour Declined', 'Tour Booked'))).toBe('s1');
  });

  it('is null when nothing mentions a tour — the admin picks one', () => {
    expect(detectTourStage(stages('New Lead', 'Contacted', 'Appointment Booked'))).toBeNull();
    expect(detectTourStage([])).toBeNull();
  });
});

describe('what a stage name says about a tour', () => {
  it('implies a tour was booked for the tour stages and everything after one', () => {
    for (const name of ['Tour Booked', 'Toured', 'Tour Completed', 'Post-Tour Follow Up', 'Deposit Paid', 'Moved In', 'Move-In Scheduled',
      'No-Show', 'No Show (Tour)', 'Rescheduled', 'Showed Up', 'Attended']) {
      expect(stageImpliesTourBooked(name), name).toBe(true);
    }
  });

  it('does not for the stages before one, or for ones that say there was none', () => {
    for (const name of ['New Lead', 'Contacted (Responded)', 'Attempt 1', 'Dead leads', 'Unqualified', 'Nurture', 'No Tour', 'Never Toured', 'Tour Declined', 'Tour Cancelled']) {
      expect(stageImpliesTourBooked(name), name).toBe(false);
    }
  });

  it('counts a tour as not completed only while its lead sits in a No-Show or Rescheduled stage', () => {
    for (const name of ['No-Show', 'No Show', 'Tour No-Show', 'Rescheduled', 'Tour Rescheduled', 'Reschedule Needed']) {
      expect(stageIsTourNotCompleted(name), name).toBe(true);
    }
    for (const name of ['Tour Booked', 'Toured', 'Moved In', 'Showed Up']) {
      expect(stageIsTourNotCompleted(name), name).toBe(false);
    }
  });
});

// ── A realistic facility pipeline ───────────────────────────────────────────
const ALF_STAGES = [
  { id: 'new', name: 'New Lead', position: 0 },
  { id: 'contacted', name: 'Contacted', position: 1 },
  { id: 'booked', name: 'Tour Booked', position: 2 },
  { id: 'toured', name: 'Toured', position: 3 },
  { id: 'noshow', name: 'Tour No-Show', position: 4 },
  { id: 'resched', name: 'Tour Rescheduled', position: 5 },
  { id: 'deposit', name: 'Deposit Paid', position: 6 },
  { id: 'moved', name: 'Moved In', position: 7 },
  { id: 'notour', name: 'No Tour - Not Interested', position: 8 },
  { id: 'unq', name: 'Unqualified', position: 9 },
];
const opp = (stage: string, n = 1) => Array.from({ length: n }, () => ({ pipelineStageId: stage }));
const IDS = { leads: 'new', contacted: 'contacted', inhome: 'booked', unqualified: 'unq' };

describe('computeStageBreakdown — ALF counts tours', () => {
  const opps = [
    ...opp('new', 4), ...opp('contacted', 3),
    ...opp('booked', 2),     // booked, not yet toured
    ...opp('toured', 3),     // toured
    ...opp('noshow', 1),     // booked, did not show
    ...opp('resched', 1),    // booked, moved
    ...opp('deposit', 1), ...opp('moved', 2), // went on after touring
    ...opp('notour', 2),     // never toured — must not count
    ...opp('unq', 1),
  ];

  it('counts every lead that ever reached a tour — not just the ones still in the booked stage', () => {
    const b = computeStageBreakdown(opps, ALF_STAGES, IDS, 'alf');
    // booked 2 + toured 3 + no-show 1 + rescheduled 1 + deposit 1 + moved in 2
    expect(b.inhome).toBe(10);
    expect(b.phone).toBe(10); // "appointments" everywhere downstream is the tour count
    expect(b.leads).toBe(opps.length);
    expect(b.contacted).toBe(3);
    expect(b.unqualified).toBe(1);
  });

  it('assumes a booked tour was completed unless its lead sits in a No-Show or Rescheduled stage', () => {
    const b = computeStageBreakdown(opps, ALF_STAGES, IDS, 'alf');
    expect(b.noShow).toBe(2); // the no-show and the rescheduled one
    expect(b.phone - b.noShow).toBe(8); // tours completed
  });

  it('counts nothing when the pipeline has no tour stage at all', () => {
    const b = computeStageBreakdown(opp('new', 3), [{ id: 'new', name: 'New Lead', position: 0 }], { leads: 'new' }, 'alf');
    expect(b).toMatchObject({ leads: 3, phone: 0, inhome: 0, noShow: 0 });
  });

  it('uses the explicitly chosen tour stage even when its name does not say "tour"', () => {
    const stages = [{ id: 'a', name: 'New Lead', position: 0 }, { id: 'b', name: 'Visit Set', position: 1 }];
    const b = computeStageBreakdown([...opp('a', 2), ...opp('b', 3)], stages, { leads: 'a', inhome: 'b' }, 'alf');
    expect(b.inhome).toBe(3);
  });

  it('ignores the call-booked stage — a facility has no call step to count', () => {
    const stages = [...ALF_STAGES, { id: 'call', name: 'Discovery Call Booked', position: 10 }];
    const b = computeStageBreakdown([...opp('call', 5), ...opp('booked', 1)], stages, { ...IDS, phone: 'call' }, 'alf');
    expect(b.phone).toBe(1);
  });
});

describe('computeStageBreakdown — AV is unchanged', () => {
  const stages = [
    { id: 'new', name: 'New Lead', position: 0 },
    { id: 'phone', name: 'Discovery Call Booked', position: 1 },
    { id: 'home', name: 'In-Home Estimate Booked', position: 2 },
    { id: 'quoted', name: 'Quoted', position: 3 },
    { id: 'noshow', name: 'No-Show (Call)', position: 4 },
    { id: 'resched', name: 'Rescheduled', position: 5 },
  ];
  const opps = [...opp('new', 3), ...opp('phone', 2), ...opp('home', 1), ...opp('quoted', 1), ...opp('noshow', 1), ...opp('resched', 1)];
  const ids = { leads: 'new', phone: 'phone', inhome: 'home' };

  it('gives the same answer with or without saying "av", and a rescheduled stage is still not a no-show', () => {
    const plain = computeStageBreakdown(opps, stages, ids);
    expect(computeStageBreakdown(opps, stages, ids, 'av')).toEqual(plain);
    // phone: the 2 booked calls + the in-home one + "Quoted" + the call no-show (a bare "Rescheduled" does not say which kind)
    expect(plain).toEqual({ leads: 9, contacted: 0, unqualified: 0, phone: 5, inhome: 2, noShow: 1 });
  });

  it('keeps a Rescheduled stage out of the no-shows on AV but takes it out of completed tours on ALF', () => {
    const stagesAlf = [{ id: 'booked', name: 'Tour Booked', position: 0 }, { id: 'resched', name: 'Rescheduled', position: 1 }];
    const both = [...opp('booked', 2), ...opp('resched', 1)];
    expect(computeStageBreakdown(both, stagesAlf, { inhome: 'booked' }, 'alf')).toMatchObject({ phone: 3, noShow: 1 });
    expect(computeStageBreakdown(both, stagesAlf, { phone: 'booked', inhome: 'booked' }, 'av').noShow).toBe(0);
  });
});

describe('the Lead Tracker suggests a facility\'s stages from its tour vocabulary', () => {
  const alf = (name: string) => suggestByName(name, 'alf');

  it.each([
    ['New Lead', 'new'], ['Contacted', 'contacted'], ['Attempt 1', 'attempting'], ['Dead leads (5+ calls no response)', 'dead'],
    ['Tour Booked', 'booked'], ['Tour Scheduled', 'booked'], ['Schedule Tour', 'booked'], ['Tour', 'booked'],
    ['Toured', 'showed'], ['Tour Completed', 'showed'], ['Post-Tour Follow Up', 'showed'],
    ['Tour No-Show', 'no_show'], ['Tour Rescheduled', 'rescheduled'],
    ['Deposit Paid', 'deposit_paid'], ['Application Sent', 'deposit_paid'],
    ['Moved In', 'won'], ['Move-In Scheduled', 'won'],
    ["Didn't Move In", 'didnt_close'],
    ['No Tour - Not Interested', 'dead'], ['Never Toured', 'dead'], ['Tour Declined', 'dead'],
  ] as const)('%s → %s', (name, expected) => {
    expect(alf(name)).toBe(expected);
  });

  it('leaves AV\'s suggestions exactly as they were — "Toured" and "Moved In" mean nothing there', () => {
    expect(suggestByName('Toured')).toBeNull();
    expect(suggestByName('Moved In')).toBeNull();
    expect(suggestByName('Tour Booked')).toBe('booked');
    expect(suggestByName('Tour Booked', 'av')).toBe('booked');
    expect(suggestByName('Zebra', 'alf')).toBeNull();
  });

  it('prefers the stage the admin picked at onboarding, whatever it is called', () => {
    const out = suggestStages([{ id: 'a', name: 'Visit Set' }, { id: 'b', name: 'Toured' }], { stage_inhome: 'a' }, 'alf');
    expect(out.get('a')).toBe('booked');
    expect(out.get('b')).toBe('showed');
  });
});

describe('stage names on each side of the Lead Tracker', () => {
  it('say tour where AV says appointment, for the same eleven stages', () => {
    expect(stageLabelsFor('alf')).toBe(ALF_STAGE_LABELS);
    expect(ALF_STAGE_LABELS.booked).toBe('Tour booked');
    expect(ALF_STAGE_LABELS.showed).toBe('Toured');
    expect(ALF_STAGE_LABELS.won).toBe('Moved in');
    expect(Object.keys(ALF_STAGE_LABELS)).toEqual([...STAGE_KEYS]);
    // untouched stages keep AV's wording
    expect(ALF_STAGE_LABELS.new).toBe(STAGE_LABELS.new);
    expect(ALF_STAGE_LABELS.dead).toBe(STAGE_LABELS.dead);
  });

  it('leave AV as it has always read — also for a team page that names no side', () => {
    expect(stageLabelsFor('av')).toBe(STAGE_LABELS);
    expect(stageLabelsFor(undefined)).toBe(STAGE_LABELS);
    expect(stageShortFor(null)).toBe(STAGE_SHORT);
    expect(STAGE_LABELS.booked).toBe('Booked');
    expect(STAGE_LABELS.showed).toBe('Showed');
    expect(STAGE_LABELS.won).toBe('Won');
  });
});
