import {mkdir, writeFile} from 'node:fs/promises';
import {performance} from 'node:perf_hooks';
import {Database} from '../src/database.js';
import '../src/config.js';

if (
  new URL(process.env.DATABASE_URL || 'postgresql://localhost/').pathname !==
  '/dsh_market_test'
)
  throw new Error('Benchmarks require the isolated dsh_market_test database.');
const db = new Database();
await db.$executeRawUnsafe('CREATE EXTENSION IF NOT EXISTS pg_trgm');
await db.$executeRawUnsafe(
  'CREATE TEMP TABLE benchmark_plugins (id int, title text, description text)',
);
await db.$executeRawUnsafe(
  "INSERT INTO benchmark_plugins SELECT n, 'DSH plugin ' || n, CASE WHEN n % 100 = 0 THEN 'calculator numeric mathematics' ELSE 'local workflow memory tool ' || n END FROM generate_series(1,50000) n",
);
await db.$executeRawUnsafe('ANALYZE benchmark_plugins');
async function measure() {
  const durations: number[] = [];
  const query =
    "SELECT id FROM benchmark_plugins WHERE description ILIKE '%calculator%' ORDER BY id LIMIT 20";
  await db.$queryRawUnsafe(query);
  for (let i = 0; i < 15; i++) {
    const start = performance.now();
    await db.$queryRawUnsafe(query);
    durations.push(performance.now() - start);
  }
  const plan = await db.$queryRawUnsafe(
    `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`,
  );
  return {
    durationsMs: durations,
    medianMs: [...durations].sort((a, b) => a - b)[7],
    plan,
  };
}
const before = await measure();
await db.$executeRawUnsafe(
  'CREATE INDEX benchmark_description_trgm ON benchmark_plugins USING gin (description gin_trgm_ops)',
);
await db.$executeRawUnsafe('ANALYZE benchmark_plugins');
const after = await measure();
await mkdir('docs/evidence', {recursive: true});
await writeFile(
  'docs/evidence/query-benchmark.json',
  JSON.stringify(
    {
      rows: 50000,
      repetitions: 15,
      cache:
        'one warm-up query; warm cache; network-inclusive client time; no cold-cache claim',
      query: 'description ILIKE calculator, ORDER BY id LIMIT 20',
      before,
      after,
    },
    null,
    2,
  ),
);
console.log(
  JSON.stringify({
    beforeMedianMs: before.medianMs,
    afterMedianMs: after.medianMs,
  }),
);
await db.$disconnect();
