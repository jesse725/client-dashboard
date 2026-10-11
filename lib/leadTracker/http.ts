// Small request/response helpers shared by the tracker routes.

import { NextResponse } from 'next/server';
import { TrackerInputError } from './access';

// Lead names are personal data: never let a proxy or the browser cache a response.
export function ok<T>(data: T, init: { status?: number } = {}): NextResponse {
  return NextResponse.json(data, { status: init.status ?? 200, headers: { 'Cache-Control': 'no-store' } });
}

export function parseId(raw: string | undefined, what = 'id'): number {
  if (!raw || !/^\d+$/.test(raw) || Number(raw) < 1) throw new TrackerInputError(`Invalid ${what}.`);
  return Number(raw);
}

export async function readJson(req: Request): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    throw new TrackerInputError('Expected a JSON body.');
  }
}
