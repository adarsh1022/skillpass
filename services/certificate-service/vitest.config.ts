import { configDefaults, defineConfig } from 'vitest/config';

// Unit tests only. Real-PostgreSQL tests: `npm run test:db`; broker tests: `npm run test:integration`.
export default defineConfig({
  test: { exclude: [...configDefaults.exclude, 'test/db/**', 'test/integration/**'] },
});
