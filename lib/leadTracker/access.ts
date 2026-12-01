// Who may touch the Lead Tracker, and the one wrapper every tracker route is
// built with.
//
//   admin  — session role 'admin' AND the users row still exists. May do everything.
//   team   — session role 'employee' AND an active employees row. View only.
//   anyone else (clients included, anonymous) — nothing, ever.
//
// This is an ALLOWLIST on role. It deliberately does not use "has an
// employeeId" (the guard the payroll routes use): password logins attach an
// employeeId to any linked user, so a `client` session carrying one can exist,
// and that must never read as team access.
//
// Both facts are re-checked against the database on every request — the
// session is a JWT minted at login and never re-validated elsewhere, so
// without this a deactivated employee or deleted admin would keep access for
// the token's remaining life.
//
// A TrackerActor can only be produced by actorFromSession(); store.ts takes one
// as its first argument and asserts its level, so a route can't reach tracker
// data without one.

import { getServerSession } from 'next-auth';
import { NextResponse } from 'next/server';
import { authOptions } from '@/lib/auth';
import { getDb } from '@/lib/db';

declare const actorBrand: unique symbol;

export interface TrackerActor {
  readonly [actorBrand]: true;
  readonly level: 'admin' | 'team';
  readonly email: string | null;
  readonly name: string | null;
}

export type TrackerLevel = 'view' | 'admin';

export class TrackerAccessError extends Error {
  constructor(message = 'Forbidden') {
    super(message);
    this.name = 'TrackerAccessError';
  }
}

// A request the caller got wrong (bad id, bad filter, nothing to do) — becomes a 400/404.
export class TrackerInputError extends Error {
  constructor(message: string, public status: 400 | 404 | 409 = 400) {
    super(message);
    this.name = 'TrackerInputError';
  }
}

export interface SessionLike {
  user?: {
    role?: string | null;
    id?: string | number | null;
    employeeId?: string | number | null;
    email?: string | null;
    name?: string | null;
  } | null;
}

export interface ActorLookup {
  adminUserExists(userId: number): boolean;
  employeeIsActive(employeeId: number): boolean;
}

const dbLookup: ActorLookup = {
  adminUserExists(userId) {
    const r = getDb().prepare(`SELECT 1 AS ok FROM users WHERE id = ? AND role = 'admin'`).get(userId);
    return !!r;
  },
  employeeIsActive(employeeId) {
    const r = getDb().prepare('SELECT 1 AS ok FROM employees WHERE id = ? AND active = 1').get(employeeId);
    return !!r;
  },
};

function positiveInt(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : NaN;
  return Number.isInteger(n) && n > 0 ? n : null;
}

function make(level: 'admin' | 'team', email: string | null, name: string | null): TrackerActor {
  return { level, email, name } as TrackerActor;
}

export function actorFromSession(session: SessionLike | null | undefined, lookup: ActorLookup = dbLookup): TrackerActor | null {
  const u = session?.user;
  if (!u) return null;
  const email = u.email ?? null;
  const name = u.name ?? null;

  if (u.role === 'admin') {
    const id = positiveInt(u.id);
    if (id === null || !lookup.adminUserExists(id)) return null;
    return make('admin', email, name);
  }
  if (u.role === 'employee') {
    const id = positiveInt(u.employeeId);
    if (id === null || !lookup.employeeIsActive(id)) return null;
    return make('team', email, name);
  }
  return null;
}

// The one other way to get an actor. The agent API (app/api/agent) authenticates with a key the owner
// made (lib/agent/keys.ts) that edits client data the way an admin does — this is how its routes reach
// the stage mapping. Its changes are recorded as "agent:<key name>". Call it only behind agentRoute.
export function actorForAgent(keyName: string): TrackerActor {
  return make('admin', `agent:${keyName}`, keyName);
}

// Store-level assertions: the second line of defence behind the route wrapper.
export function assertView(actor: TrackerActor | null | undefined): asserts actor is TrackerActor {
  if (!actor || (actor.level !== 'admin' && actor.level !== 'team')) throw new TrackerAccessError();
}

export function assertAdmin(actor: TrackerActor | null | undefined): asserts actor is TrackerActor {
  if (!actor || actor.level !== 'admin') throw new TrackerAccessError();
}

function json(status: number, error: string): NextResponse {
  return NextResponse.json({ error }, { status });
}

// Every handler under app/api/tracker/** is created with this — a static test
// fails on any exported handler that isn't. It authenticates, authorises,
// passes the actor in, and turns the tracker's errors into responses. The
// guard runs BEFORE the handler touches anything, so a forbidden caller can't
// learn whether an id exists.
export function trackerRoute<P = Record<string, string>>(
  level: TrackerLevel,
  handler: (req: Request, actor: TrackerActor, ctx: { params: P }) => Promise<Response>,
) {
  return async (req: Request, ctx?: { params: Promise<P> }): Promise<Response> => {
    const session = await getServerSession(authOptions);
    if (!session) return json(401, 'Unauthorized');

    const actor = actorFromSession(session as SessionLike);
    if (!actor) return json(403, 'Forbidden');
    if (level === 'admin' && actor.level !== 'admin') return json(403, 'Forbidden');

    try {
      const params = ctx?.params ? await ctx.params : ({} as P);
      return await handler(req, actor, { params });
    } catch (e) {
      if (e instanceof TrackerAccessError) return json(403, 'Forbidden');
      if (e instanceof TrackerInputError) return json(e.status, e.message);
      console.error('[leadTracker] route error:', e instanceof Error ? e.message : e);
      return json(500, 'Something went wrong.');
    }
  };
}
