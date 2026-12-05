import {mkdir, writeFile} from 'node:fs/promises';
import {AgentService} from '../src/agent.js';
import {Catalog} from '../src/catalog.js';
import {Database} from '../src/database.js';
import type {Queue} from '../src/queue.js';
import {config} from '../src/config.js';

const db = new Database();
const queue = {send: async () => {}} as unknown as Queue;
const service = new AgentService(db, queue, new Catalog(db));
const user = await db.user.findFirst({select: {id: true}});
if (!user)
  throw new Error('Run the smoke test after creating a verified user.');
const row = await db.agentRun.create({
  data: {
    prompt:
      process.env.AGENT_SMOKE_PROMPT ||
      '帮我找可以做数学计算的插件，读取详情，比较至少两款插件，说明准确版本、来源和兼容信息限制。',
    ipHash: 'acceptance-test',
    userId: user.id,
    model: config.AGENT_MODEL,
  },
});
await service.process(row.id);
const result = await service.get(row.id, user.id);
await mkdir('docs/evidence', {recursive: true});
await writeFile(
  'docs/evidence/agent-live.json',
  JSON.stringify(result, null, 2) + '\n',
);
console.log(
  JSON.stringify({
    id: row.id,
    status: result.status,
    error: result.error,
    answer: result.answer,
    tools: result.calls.map(c => ({name: c.tool, durationMs: c.durationMs})),
  }),
);
await db.$disconnect();
if (result.status !== 'succeeded') process.exitCode = 1;
