import {defineConfig} from 'vitest/config';
import 'dotenv/config';
if (
  new URL(process.env.DATABASE_URL || 'postgresql://localhost/').pathname !==
  '/dsh_market_test'
)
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
