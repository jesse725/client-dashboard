// Funnel rates for one client over one set of leads. Pure.
//
//   Contact rate = reached Contacted ÷ all leads
//   Booking rate = reached Booked    ÷ reached Contacted
//   Show rate    = reached Showed    ÷ reached Booked, counting only booked
//                  leads whose appointment is already in the past — and n/a until
//                  at least one of them has a recorded outcome (Showed or No-show)
//   Close rate   = reached Won       ÷ reached Showed
//
// "Reached" means the lead's furthest PATH stage (see stages.ts) is at or past
// that rung — a Dead lead keeps whatever it reached before it died.
// A zero denominator gives null (rendered "n/a"), never 0% and never NaN.

import { StageKey } from './stages';

export interface RateLead {
  currentStage: StageKey | null;
  reachedOrder: number;
  appointmentAt: string | null;
}

export interface Rate {
  num: number;
  den: number;
  // null = no data to judge (zero denominator)
  pct: number | null;
}

export interface Funnel {
  // Every lead in the window, mapped or not.
  total: number;
  // Leads with a canonical stage — the only ones rates are computed from.
  mapped: number;
  contact: Rate;
  booking: Rate;
  show: Rate;
  close: Rate;
}

function rate(num: number, den: number): Rate {
  return { num, den, pct: den > 0 ? (num / den) * 100 : null };
}

export function computeFunnel(leads: readonly RateLead[], nowIso: string): Funnel {
  const mapped = leads.filter((l) => l.currentStage !== null);

  let contacted = 0, booked = 0, showedAll = 0, won = 0;
  let showEligible = 0, showShowed = 0, showNoShow = 0;

  for (const l of mapped) {
    const r = l.reachedOrder;
    if (r >= 1) contacted++;
    if (r >= 2) booked++;
    if (r >= 3) showedAll++;
    if (r >= 5) won++;

    if (r >= 2) {
      // An appointment has demonstrably happened if the lead reached Showed or
      // sits in No-show; otherwise it counts only once its date has passed. A
      // booked lead with a future — or unknown — appointment is left out.
      const happened =
        r >= 3 ||
        l.currentStage === 'no_show' ||
        (l.appointmentAt !== null && l.appointmentAt <= nowIso);
      if (happened) {
        showEligible++;
        if (r >= 3) showShowed++;
        else if (l.currentStage === 'no_show') showNoShow++;
      }
    }
  }

  return {
    total: leads.length,
    mapped: mapped.length,
    contact: rate(contacted, mapped.length),
    booking: rate(booked, contacted),
    // An appointment whose date has passed but that still sits in Booked means nobody updated
    // the stage — not that nobody turned up. With not one outcome (Showed or No-show) recorded
    // among them, 0% would only report the missing updates, so there is no rate yet.
    show: showShowed + showNoShow > 0 ? rate(showShowed, showEligible) : rate(0, 0),
    close: rate(won, showedAll),
  };
}

// "Strictly below target", done on integers so 3-of-10 against a 30% target is
// exactly equal (not flagged) rather than at the mercy of 0.1 + 0.2 style error.
export function isBelowTarget(r: Rate, targetPct: number): boolean {
  if (r.den <= 0) return false;
  return r.num * 100 < targetPct * r.den;
}
