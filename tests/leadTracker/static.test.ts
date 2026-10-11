import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

// Structural guarantees, checked against the source itself. These are what
// stop a future change from quietly opening a hole: the runtime tests only
// cover the routes that exist today.

const ROOT = join(__dirname, '..', '..');

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (['node_modules', '.next', '.git', 'data', 'tests'].includes(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(name)) out.push(p);
  }
  return out;
}

const files = [...walk(join(ROOT, 'app')), ...walk(join(ROOT, 'lib')), ...walk(join(ROOT, 'components')), join(ROOT, 'instrumentation.ts')];
const rel = (p: string) => relative(ROOT, p).split('\\').join('/');
const read = (p: string) => readFileSync(p, 'utf8');

describe('only the repository layer touches tracker tables', () => {
  const ALLOWED = new Set(['lib/db.ts', 'lib/leadTracker/repo.ts']);

  it('no other source file names a tracker_* table', () => {
    const offenders = files.filter((f) => !ALLOWED.has(rel(f)) && /\btracker_[a-z_]+/.test(read(f))).map(rel);
    expect(offenders).toEqual([]);
  });

  it('routes, pages and components never import the repo, sync or GHL layers directly', () => {
    const FORBIDDEN = /from ['"](@\/lib\/leadTracker\/(repo|sync|mirror|ghlSource|scheduler|state)|\.\.?\/[^'"]*leadTracker\/(repo|sync|mirror|ghlSource|scheduler|state))['"]/;
    const offenders = files
      .filter((f) => rel(f).startsWith('app/') || rel(f).startsWith('components/'))
      .filter((f) => FORBIDDEN.test(read(f)))
      .map(rel);
    expect(offenders).toEqual([]);
  });

  it('client components import only types and pure modules from the tracker library', () => {
    const SERVER_ONLY = /from ['"]@\/lib\/leadTracker\/(access|store|http)['"]/;
    const offenders = files
      .filter((f) => rel(f).startsWith('components/leadTracker/') || /^app\/employee\/lead-tracker\/page\.tsx$/.test(rel(f)))
      .filter((f) => {
        const src = read(f);
        return /^['"]use client['"]/.test(src.trimStart()) && SERVER_ONLY.test(src);
      })
      .map(rel);
    expect(offenders).toEqual([]);
  });
});

describe('every tracker route is built with the guard wrapper', () => {
  const routeFiles = files.filter((f) => rel(f).startsWith('app/api/tracker/') && f.endsWith('route.ts'));

  it('finds the routes', () => {
    expect(routeFiles.length).toBeGreaterThanOrEqual(10);
  });

  it.each(routeFiles.map((f) => [rel(f), f] as const))('%s', (_name, f) => {
    const src = read(f);
    // No bare handlers: every exported method must come from trackerRoute().
    expect(src, 'a bare exported function would skip the guard').not.toMatch(/export\s+(async\s+)?function\s+(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/);
    const exports = [...src.matchAll(/export\s+const\s+(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s*=\s*([^\n(]*)\(/g)];
    expect(exports.length).toBeGreaterThan(0);
    for (const m of exports) expect(m[2].trim(), `${m[1]} is not built with trackerRoute`).toBe('trackerRoute' + (m[2].includes('<') ? m[2].trim().slice('trackerRoute'.length) : ''));
    // …and nothing re-exports a handler from somewhere else.
    expect(src).not.toMatch(/export\s*\{[^}]*\b(GET|POST|PUT|PATCH|DELETE)\b[^}]*\}\s*from/);
  });
});

describe('the tracker never writes to GoHighLevel', () => {
  it('no tracker module issues a non-GET request', () => {
    const tracker = files.filter((f) => rel(f).startsWith('lib/leadTracker/'));
    const offenders = tracker.filter((f) => /method:\s*['"`](POST|PUT|PATCH|DELETE)['"`]/i.test(read(f))).map(rel);
    expect(offenders).toEqual([]);
  });
});

describe('background sync', () => {
  it('register() starts nothing at import time and guards every environment', () => {
    const src = read(join(ROOT, 'instrumentation.ts'));
    expect(src).toMatch(/NEXT_RUNTIME !== 'nodejs'/);
    expect(src).toMatch(/phase-production-build/);
    expect(src).toMatch(/try\s*{/);
    // Must not touch the database during startup.
    expect(src).not.toMatch(/getDb|better-sqlite3/);
  });
});
