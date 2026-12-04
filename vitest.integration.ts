import {defineConfig} from 'vitest/config';
import 'dotenv/config';
if (!process.env.DATABASE_URL?.includes('/dsh_market_test'))
  throw new Error(
    'Integration tests require a dedicated dsh_market_test database.',
  );
export default defineConfig({
  test: {
    include: ['test/integration/**/*.test.ts'],
    fileParallelism: false,
    testTimeout: 120000,
    hookTimeout: 30000,
    env: {NODE_ENV: 'test'},
  },
});
