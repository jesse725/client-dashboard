import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

// Dev-only test runner. Excluded from the Next build's typecheck (see
// tsconfig.json) so a missing devDependency can never break a deploy.
export default defineConfig({
  resolve: {
    alias: { '@': fileURLToPath(new URL('./', import.meta.url)) },
  },
  test: {
    environment: 'node',
    // Every test file runs in its own process, so each gets its own throwaway
    // in-memory database (lib/db.ts reads this at import time).
    env: { DATABASE_PATH: ':memory:' },
    include: ['tests/**/*.test.ts'],
    // better-sqlite3 is a native module — separate processes, not worker threads.
    pool: 'forks',
    testTimeout: 20_000,
  },
});
