import {Database} from '../src/database.js';
import '../src/config.js';

const db = new Database();
const sources = [
  {
    id: 'b15150fb-9af4-46de-b6f9-3bca8d631001',
    name: 'DSH.SO 公开市场',
    url: 'https://cdn.dsh.so/market/index.json',
    kind: 'index',
    maxEntries: 300,
    priority: 100,
  },
  {
    id: 'b15150fb-9af4-46de-b6f9-3bca8d631002',
    name: 'npm · DSH Calculator',
    url: 'https://registry.npmjs.org/@qqiqiq%2Fdsh-calculator',
    kind: 'npm',
    maxEntries: 1,
    priority: 10,
  },
  {
    id: 'b15150fb-9af4-46de-b6f9-3bca8d631003',
    name: 'npm · Auto Collapse',
    url: 'https://registry.npmjs.org/dsh-auto-collapse',
    kind: 'npm',
    maxEntries: 1,
    priority: 20,
  },
  {
    id: 'b15150fb-9af4-46de-b6f9-3bca8d631004',
    name: 'npm · Math Calculator',
    url: 'https://registry.npmjs.org/dsh-math-calculator',
    kind: 'npm',
    maxEntries: 1,
    priority: 30,
  },
];
for (const data of sources)
  await db.source.upsert({where: {id: data.id}, create: data, update: {}});
console.log(
  `Configured ${sources.length} real sources; run an authenticated sync to fetch data.`,
);
await db.$disconnect();
