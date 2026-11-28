import { defineConfig } from 'vitest/config';

// Real-PostgreSQL tests (embedded-postgres: no Docker needed). `npm run test:db`.
export default defineConfig({
  test: {
    include: ['test/db/**/*.db.test.ts'],
    globalSetup: ['test/db/global-setup.ts'],
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 180_000,
  },
});
