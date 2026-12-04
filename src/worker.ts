import {NestFactory} from '@nestjs/core';
import {AppModule} from './app.js';
import {AgentService} from './agent.js';
import {CacheService} from './cache.js';
import {Database} from './database.js';
import {Queue} from './queue.js';
import {SyncService} from './sync.js';

const app = await NestFactory.createApplicationContext(AppModule, {
  logger: ['log', 'warn', 'error'],
});
app.enableShutdownHooks();
const db = app.get(Database);
const queue = app.get(Queue);

async function recover() {
  const stale = new Date(Date.now() - 180000);
  await db.syncRecord.updateMany({
    where: {status: 'running', heartbeatAt: {lt: stale}},
    data: {
      status: 'interrupted',
      error: 'Worker 中断，可从已保存快照与进度恢复。',
    },
  });
  await db.cachedArtifact.updateMany({
    where: {status: 'downloading', heartbeatAt: {lt: stale}},
    data: {status: 'failed', error: '下载中断，可保留已下载部分重新请求。'},
  });
  await db.agentRun.updateMany({
    where: {status: 'running', createdAt: {lt: new Date(Date.now() - 300000)}},
    data: {
      status: 'failed',
      error: 'Agent 执行中断，请重新发起。',
      finishedAt: new Date(),
    },
  });
  for (const task of await db.syncRecord.findMany({where: {status: 'queued'}}))
    await queue.send('sync', task.id);
  for (const task of await db.cachedArtifact.findMany({
    where: {status: 'queued'},
  }))
    await queue.send('cache', task.id);
  for (const task of await db.agentRun.findMany({where: {status: 'queued'}}))
    await queue.send('agent', task.id);
}

await recover();
await queue.boss.work<{id: string}>(
  'sync',
  {batchSize: 1, pollingIntervalSeconds: 1},
  async jobs => {
    for (const job of jobs) await app.get(SyncService).process(job.data.id);
  },
);
await queue.boss.work<{id: string}>(
  'cache',
  {batchSize: 1, pollingIntervalSeconds: 1},
  async jobs => {
    for (const job of jobs) await app.get(CacheService).process(job.data.id);
  },
);
await queue.boss.work<{id: string}>(
  'agent',
  {batchSize: 1, pollingIntervalSeconds: 1},
  async jobs => {
    for (const job of jobs) await app.get(AgentService).process(job.data.id);
  },
);
const timer = setInterval(() => {
  void recover().catch(() => console.error('Recovery sweep failed.'));
}, 60000);
timer.unref();
console.log('DSH Market worker ready.');
