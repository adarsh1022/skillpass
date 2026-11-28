import { configDefaults, defineConfig } from 'vitest/config';

// Unit tests only. Real-PostgreSQL tests live in test/db and run with `npm run test:db`.
export default defineConfig({
  test: { exclude: [...configDefaults.exclude, 'test/db/**'] },
});
