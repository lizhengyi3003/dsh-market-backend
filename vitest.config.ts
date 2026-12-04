import {defineConfig} from 'vitest/config';
import 'dotenv/config';

export default defineConfig({
  test: {
    include: ['test/unit/**/*.test.ts'],
    environment: 'node',
    env: {NODE_ENV: 'test'},
  },
});
