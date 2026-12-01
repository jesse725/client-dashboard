// The one wrapper every /api/agent handler is built with (a test fails on any that isn't): it
// authenticates the key before anything else is touched, and turns errors into plain answers an
// agent can act on.

import { NextResponse } from 'next/server';
import { TrackerAccessError, TrackerInputError } from '@/lib/leadTracker/access';
import { AgentIdentity, authenticateAgent } from './keys';

export class AgentError extends Error {
  constructor(public status: 400 | 404, message: string, public details?: string[]) {
    super(message);
    this.name = 'AgentError';
  }
}

// Client and lead data: never cached by a proxy or a client.
export function agentJson(data: unknown, status = 200): NextResponse {
  return NextResponse.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
}

export function idParam(raw: string | undefined, what: string): number {
  if (!raw || !/^\d+$/.test(raw) || Number(raw) < 1) throw new AgentError(400, `Invalid ${what}.`);
  return Number(raw);
}

export async function jsonBody(req: Request): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    throw new AgentError(400, 'Expected a JSON body.');
  }
}

export function agentRoute<P = Record<string, string>>(
  handler: (req: Request, agent: AgentIdentity, ctx: { params: P }) => Promise<Response>,
) {
  return async (req: Request, ctx?: { params: Promise<P> }): Promise<Response> => {
    const agent = authenticateAgent(req.headers.get('authorization'));
    if (!agent) return agentJson({ error: 'Missing, wrong or revoked API key. Send it as: Authorization: Bearer <key>' }, 401);
    try {
      const params = ctx?.params ? await ctx.params : ({} as P);
      return await handler(req, agent, { params });
    } catch (e) {
      if (e instanceof AgentError) return agentJson({ error: e.message, ...(e.details ? { details: e.details } : {}) }, e.status);
      if (e instanceof TrackerInputError) return agentJson({ error: e.message }, e.status);
      if (e instanceof TrackerAccessError) return agentJson({ error: 'Forbidden' }, 403);
      console.error('[agent] route error:', e instanceof Error ? e.message : e);
      return agentJson({ error: 'Something went wrong.' }, 500);
    }
  };
}
