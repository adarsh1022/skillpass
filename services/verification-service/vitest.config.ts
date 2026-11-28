import { configDefaults, defineConfig } from 'vitest/config';

// Unit tests only. Real-PostgreSQL tests: `npm run test:db`.
export default defineConfig({
  test: { exclude: [...configDefaults.exclude, 'test/db/**'] },
});
