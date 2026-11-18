// Pre-fills a stage mapping. Suggestions are only ever SUGGESTIONS — an admin
// must confirm each one; nothing here is applied automatically.
//
// Two sources, strongest first:
//   1. stage ids the client already confirmed during onboarding ("Fetch
//      Stages" → clients.stage_leads / stage_contacted / …), which the admin
//      picked by hand;
//   2. the stage's NAME, matched against keyword rules.

import type { Side } from '@/lib/side';
import { StageKey } from './stages';

// First match wins, so order matters: "Dead leads (5+ calls no response)" must
// hit Dead before the word "leads" can make it New, "Closed Lost" must hit
// Didn't close before the bare word "lost" makes it Dead, and "Quoted
// (Following Up)" must hit Showed before "follow up" can make it Contacted.
const NAME_RULES: [RegExp, StageKey][] = [
  [/no[\s-]?show/i, 'no_show'],
  [/re[\s-]?sched/i, 'rescheduled'],
  [/deposit/i, 'deposit_paid'],
  [/\b(converted|customer|closed[\s-]?won|won|sold|signed)\b/i, 'won'],
  [/\b(did(n'?t| not) close|no sale|not closed|closed[\s-]?lost)\b/i, 'didnt_close'],
  [/\b(dead|unqualified|disqualified|not interested|wrong number|out of area|spam|dnc|lost)\b/i, 'dead'],
  [/\b(quoted|showed|show(ed)? up|attended|estimate (given|sent)|proposal)\b/i, 'showed'],
  [/\b(booked|scheduled|appointment|discovery|in[\s-]?person|in[\s-]?home)\b/i, 'booked'],
  // "Attempt 1/2/3", "1st Attempt", "Attempted", "Attempt1" — a call was made, no
  // response yet. Before "contacted" so "Attempt 2 (Follow Up)" isn't taken for it.
  [/\battempt/i, 'attempting'],
  [/\b(contacted|responded|reached|engaged|follow[\s-]?up|nurture|timeline)\b/i, 'contacted'],
  [/\b(new|incoming|fresh|hot|uncontacted)\b|^\s*leads?\b/i, 'new'],
];

// An ALF facility's pipeline says "tour" where AV's says in-home / quoted: Tour Booked, Toured,
// Tour No-Show, Moved In… These are tried first for an ALF client and only add to the rules above
// (everything else — New Lead, Contacted, Attempt 1, Dead — is named the same on both sides).
// Same rule as everywhere: the first match wins, and a suggestion is only ever a suggestion.
const ALF_NAME_RULES: [RegExp, StageKey][] = [
  [/no[\s-]?show/i, 'no_show'],
  [/re[\s-]?sched/i, 'rescheduled'],
  [/deposit|application/i, 'deposit_paid'],
  [/\b(did(n'?t| not) (move|sign)|decided against|chose (another|a different)|went (elsewhere|with another))\b/i, 'didnt_close'],
  [/\b(moved[\s-]?in|move[\s-]?in|admitted)\b/i, 'won'],
  // "No Tour", "Never toured", "Tour declined" — before the plain word "tour" can make it Booked
  [/\b(no[\s-]?tours?|never toured|tours? (declined|cancel+ed)|cancel+ed tours?)\b/i, 'dead'],
  [/\b(toured|tours? (completed?|done|held|attended)|completed tours?|post[\s-]?tour|tour follow[\s-]?up)\b/i, 'showed'],
  [/\btours?\b/i, 'booked'],
];

export function suggestByName(name: string, side: Side = 'av'): StageKey | null {
  if (side === 'alf') for (const [re, stage] of ALF_NAME_RULES) if (re.test(name)) return stage;
  for (const [re, stage] of NAME_RULES) if (re.test(name)) return stage;
  return null;
}

export interface OnboardingStageIds {
  stage_leads?: string | null;
  stage_contacted?: string | null;
  stage_unqualified?: string | null;
  stage_phone?: string | null;
  stage_inhome?: string | null;
}

// The onboarding steps and the canonical stage each one means in this agency's
// funnel: both appointment steps (phone call, in-home quote) are "Booked".
function fromOnboarding(ids: OnboardingStageIds): Map<string, StageKey> {
  const out = new Map<string, StageKey>();
  const add = (id: string | null | undefined, stage: StageKey) => {
    const v = id ? String(id).trim() : '';
    if (v && !out.has(v)) out.set(v, stage);
  };
  add(ids.stage_leads, 'new');
  add(ids.stage_contacted, 'contacted');
  add(ids.stage_unqualified, 'dead');
  add(ids.stage_phone, 'booked');
  add(ids.stage_inhome, 'booked');
  return out;
}

export function suggestStages(
  stages: { id: string; name: string }[],
  onboarding: OnboardingStageIds,
  side: Side = 'av',
): Map<string, StageKey | null> {
  const known = fromOnboarding(onboarding);
  const out = new Map<string, StageKey | null>();
  for (const s of stages) out.set(s.id, known.get(s.id) ?? suggestByName(s.name, side));
  return out;
}
