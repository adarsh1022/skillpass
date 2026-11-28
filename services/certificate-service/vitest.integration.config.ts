import { defineConfig } from 'vitest/config';

// Integration tests need real infra (npm run infra:up && npm run db:migrate). They are NOT picked
// up by `npm test` (the default include matches *.test.ts; these are *.integration.ts).
export default defineConfig({
  test: {
    include: ['test/integration/**/*.integration.ts'],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
