import {createHash} from 'node:crypto';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {createServer, type Server} from 'node:http';
import {join} from 'node:path';
import {afterAll, beforeAll, describe, expect, it, vi} from 'vitest';
import {Database} from '../../src/database.js';
import {SyncService} from '../../src/sync.js';
import {CacheService} from '../../src/cache.js';
import {Catalog} from '../../src/catalog.js';
import {IndexService} from '../../src/index-service.js';
import {AgentService} from '../../src/agent.js';
import {config, dataDir} from '../../src/config.js';
import {fingerprint, normalizeIndex} from '../../src/market.js';
import type {Queue} from '../../src/queue.js';
import {fetchUpstream} from '../../src/http.js';

vi.mock('../../src/http.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/http.js')>()),
  fetchUpstream: vi.fn(),
}));
const upstream = vi.mocked(fetchUpstream);
const db = new Database();
const queue = {send: vi.fn().mockResolvedValue(undefined)} as unknown as Queue;
const sync = new SyncService(db, queue);
const cache = new CacheService(db, queue);
const catalog = new Catalog(db);
let server: Server;
let origin: string;
let indexFixture: unknown;
let malformed = false;
let artifactMode = 'range';
let artifactRequests = 0;
const payload = Buffer.alloc(256 * 1024, 77);
const integrity =
  'sha512-' + createHash('sha512').update(payload).digest('base64');
const packageEntry = (name: string, title = name) => ({
  name: `dsh-fixture-${name}`,
  title,
  description: 'Controlled test fixture, never a production plugin.',
  metadata: {keywords: ['fixture']},
  versions: [
    {version: '1.0.0', publishTimestamp: 1795020576, source: {type: 'npm'}},
  ],
});
const snapshotA = {
  format: 1,
  title: 'Controlled fixture A',
  plugins: [packageEntry('a'), packageEntry('b'), packageEntry('c')],
};
const snapshotB = {
  ...snapshotA,
  plugins: [
    packageEntry('a'),
    packageEntry('b', 'Updated title'),
    packageEntry('d'),
  ],
};
let sourceId: string;

beforeAll(async () => {
  await db.$connect();
  await db.$executeRawUnsafe(
    'TRUNCATE "Source", "Plugin", "PluginVersion", "SyncRecord", "SourceSnapshot", "StagedPlugin", "CachedArtifact", "AgentRun", "AgentToolCall", "AdminSession", "AuditLog" CASCADE',
  );
  server = createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    if (request.url === '/index.json') {
      response.setHeader('ETag', `"${fingerprint(indexFixture)}"`);
      response.end(malformed ? '{broken json' : JSON.stringify(indexFixture));
      return;
    }
    if (request.url?.startsWith('/manifest/')) {
      const name = decodeURIComponent(request.url.split('/')[2]!);
      response.end(
        JSON.stringify({
          name,
          version: '1.0.0',
          dsh: {bundle: {patch: './cordis.patch.yml'}},
          dist: {integrity, tarball: 'https://registry.npmjs.org/fixture.tgz'},
        }),
      );
      return;
    }
    artifactRequests++;
    response.setHeader('ETag', '"stable-fixture-v1"');
    const start =
      artifactMode === 'range'
        ? Number(request.headers.range?.match(/bytes=(\d+)-/)?.[1] || 0)
        : 0;
    if (start) {
      response.statusCode = 206;
      response.setHeader(
        'Content-Range',
        `bytes ${start}-${payload.length - 1}/${payload.length}`,
      );
    }
    response.setHeader('Content-Length', payload.length - start);
    response.end(payload.subarray(start));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
  upstream.mockImplementation(async (url, headers, metrics) => {
    if (metrics) metrics.requestCount++;
    if (url.endsWith('/index.json'))
      return fetch(origin + '/index.json', {headers});
    if (url.endsWith('.tgz')) return fetch(origin + '/artifact.tgz', {headers});
    const name = decodeURIComponent(new URL(url).pathname.split('/')[1]!);
    return fetch(origin + '/manifest/' + encodeURIComponent(name), {headers});
  });
  const source = await db.source.create({
    data: {
      name: 'Controlled test source',
      url: 'https://registry.npmjs.org/index.json',
      kind: 'index',
      maxEntries: 100,
    },
  });
  sourceId = source.id;
});
afterAll(async () => {
  server.close();
  await db.$disconnect();
});

async function execute(snapshot: unknown, mode: 'full' | 'incremental') {
  indexFixture = snapshot;
  const task = await sync.trigger({source_id: sourceId, mode});
  await sync.process(task.id);
  const result = await db.syncRecord.findUniqueOrThrow({where: {id: task.id}});
  expect(result.status, result.error || '').toBe('succeeded');
  return result;
}

async function catalogState() {
  return (
    await db.plugin.findMany({
      where: {sourceId, active: true},
      include: {versions: {where: {active: true}}},
      orderBy: {packageName: 'asc'},
    })
  ).map(p => ({
    name: p.packageName,
    title: p.title,
    versions: p.versions.map(v => ({
      version: v.version,
      source: v.installSource,
      integrity: v.integrity,
    })),
  }));
}

describe.sequential('catalog publication and recovery', () => {
  it('deduplicates concurrent triggers and repeated snapshots', async () => {
    indexFixture = snapshotA;
    const tasks = await Promise.all([
      sync.trigger({source_id: sourceId, mode: 'full'}),
      sync.trigger({source_id: sourceId, mode: 'full'}),
    ]);
    expect(tasks[0]!.id).toBe(tasks[1]!.id);
    await sync.process(tasks[0]!.id);
    await execute(snapshotA, 'full');
    expect(await db.plugin.count({where: {sourceId}})).toBe(3);
    expect(await db.pluginVersion.count({where: {plugin: {sourceId}}})).toBe(3);
  });
  it('uses fewer requests for A-to-B incremental sync and reaches the same final catalog', async () => {
    const incremental = await execute(snapshotB, 'incremental');
    const expected = await catalogState();
    expect(incremental.added).toBe(1);
    expect(incremental.updated).toBe(1);
    expect(incremental.removed).toBe(1);
    await execute(snapshotA, 'full');
    const full = await execute(snapshotB, 'full');
    expect(await catalogState()).toEqual(expected);
    expect(incremental.requestCount).toBe(3);
    expect(full.requestCount).toBe(4);
    await mkdir('docs/evidence', {recursive: true});
    await writeFile(
      'docs/evidence/incremental.json',
      JSON.stringify(
        {
          fixture: 'Controlled A/B source with actual HTTP manifests',
          initial: snapshotA,
          target: snapshotB,
          incremental: {
            requests: incremental.requestCount,
            bytes: incremental.receivedBytes,
          },
          full: {requests: full.requestCount, bytes: full.receivedBytes},
          finalDataEqual: true,
        },
        null,
        2,
      ),
    );
  });
  it('keeps the last successful catalog and success time after malformed upstream data', async () => {
    const before = await catalogState();
    const source = await db.source.findUniqueOrThrow({where: {id: sourceId}});
    malformed = true;
    const task = await sync.trigger({source_id: sourceId, mode: 'full'});
    await sync.process(task.id);
    malformed = false;
    expect(
      (await db.syncRecord.findUniqueOrThrow({where: {id: task.id}})).status,
    ).toBe('failed');
    expect(await catalogState()).toEqual(before);
    expect(
      (await db.source.findUniqueOrThrow({where: {id: sourceId}}))
        .lastSuccessfulAt,
    ).toEqual(source.lastSuccessfulAt);
  });
  it('resumes a checkpointed snapshot without repeating or omitting entries', async () => {
    indexFixture = snapshotB;
    const raw = Buffer.from(JSON.stringify(snapshotB));
    const sha = createHash('sha256').update(raw).digest('hex');
    await mkdir(join(dataDir, 'snapshots'), {recursive: true});
    await writeFile(join(dataDir, 'snapshots', sha + '.json'), raw);
    const snapshot = await db.sourceSnapshot.create({
      data: {
        sourceId,
        sha256: sha,
        byteSize: raw.length,
        storagePath: `snapshots/${sha}.json`,
        originUrl: 'https://registry.npmjs.org/index.json',
      },
    });
    const task = await db.syncRecord.create({
      data: {
        sourceId,
        mode: 'incremental',
        status: 'interrupted',
        snapshotId: snapshot.id,
      },
    });
    const entries = normalizeIndex(
      snapshotB,
      'https://registry.npmjs.org/index.json',
      100,
    );
    await sync.stage(task.id, entries.slice(0, 1));
    await sync.resume(task.id);
    await sync.process(task.id);
    const result = await db.syncRecord.findUniqueOrThrow({
      where: {id: task.id},
    });
    expect(result.status).toBe('succeeded');
    expect(result.cursor).toBe(3);
    expect((await catalogState()).map(p => p.name)).toEqual([
      'dsh-fixture-a',
      'dsh-fixture-b',
      'dsh-fixture-d',
    ]);
    expect(
      await db.pluginVersion.count({
        where: {
          plugin: {sourceId},
          active: true,
          pluginId: {
            in: (
              await db.plugin.findMany({where: {sourceId, active: true}})
            ).map(p => p.id),
          },
        },
      }),
    ).toBe(3);
  });
  it('serves local search after reconnect and exports a validated unique index', async () => {
    await db.$disconnect();
    await db.$connect();
    const page = await catalog.list({
      keyword: 'fixture',
      tag: 'fixture',
      page_size: 2,
      sort: 'name',
    });
    expect(page.total).toBe(3);
    expect(page.items.length).toBe(2);
    await expect(catalog.list({page: -1})).rejects.toThrow();
    const index = await new IndexService(db).generate();
    expect(index.index.plugins.length).toBe(3);
    expect(new Set(index.index.plugins.map(p => p.name)).size).toBe(3);
  });
  it('handles no-match, missing compatibility and tool errors using real local tools', async () => {
    const agent = new AgentService(db, queue, catalog);
    const allowed = new Set<string>();
    const result = (await agent.executeTool(
      'search_plugins',
      {keyword: 'no-such-plugin-zzzz'},
      allowed,
    )) as {total: number};
    expect(result.total).toBe(0);
    const found = (await agent.executeTool(
      'search_plugins',
      {keyword: 'fixture'},
      allowed,
    )) as {items: {id: string}[]};
    const detail = (await agent.executeTool(
      'get_plugin_details',
      {id: found.items[0]!.id},
      allowed,
    )) as {versions: {compatibility: string}[]};
    expect(detail.versions[0]!.compatibility).toBe('unknown');
    await expect(
      agent.executeTool(
        'get_plugin_details',
        {id: '11111111-1111-4111-8111-111111111111'},
        allowed,
      ),
    ).rejects.toThrow();
  });
});

describe.sequential('artifact transport', () => {
  let versionId: string;
  beforeAll(async () => {
    await mkdir(join(dataDir, 'artifacts'), {recursive: true});
    const plugin = await db.plugin.findFirstOrThrow({
      where: {sourceId, active: true},
    });
    const version = await db.pluginVersion.findFirstOrThrow({
      where: {pluginId: plugin.id, active: true},
    });
    versionId = version.id;
  });
  async function prepare() {
    await db.cachedArtifact.deleteMany({where: {versionId}});
    return cache.request(versionId);
  }
  it('merges concurrent requests and exposes only a hash-verified complete file', async () => {
    await db.cachedArtifact.deleteMany({where: {versionId}});
    const jobs = await Promise.all([
      cache.request(versionId),
      cache.request(versionId),
    ]);
    expect(jobs[0]!.id).toBe(jobs[1]!.id);
    artifactRequests = 0;
    await Promise.all([cache.process(jobs[0]!.id), cache.process(jobs[0]!.id)]);
    expect(artifactRequests).toBe(1);
    const file = await cache.file(jobs[0]!.id);
    expect(await readFile(file.path)).toEqual(payload);
    const uppercaseFile = await cache.file(jobs[0]!.id.toUpperCase());
    expect(uppercaseFile.path).toBe(file.path);
    expect(await readFile(uppercaseFile.path)).toEqual(payload);
    const hit = await cache.request(versionId);
    expect(hit.cacheHit).toBe(true);
    expect(artifactRequests).toBe(1);
  });
  it('resumes a partial file when the server supports byte ranges', async () => {
    artifactMode = 'range';
    const job = await prepare();
    await writeFile(cache.path(job.id, true), payload.subarray(0, 16384));
    await db.cachedArtifact.update({
      where: {id: job.id},
      data: {
        etag: '"stable-fixture-v1"',
        expectedHash: integrity,
        upstreamUrl: 'https://registry.npmjs.org/fixture.tgz',
      },
    });
    await cache.process(job.id);
    const row = await db.cachedArtifact.findUniqueOrThrow({
      where: {id: job.id},
    });
    expect(row.status).toBe('ready');
    expect(row.resumeCount).toBe(1);
    expect(await readFile(cache.path(job.id))).toEqual(payload);
  });
  it('restarts safely when the server ignores a range request', async () => {
    artifactMode = 'no-range';
    const job = await prepare();
    await writeFile(cache.path(job.id, true), payload.subarray(0, 16384));
    await db.cachedArtifact.update({
      where: {id: job.id},
      data: {
        etag: '"stable-fixture-v1"',
        expectedHash: integrity,
        upstreamUrl: 'https://registry.npmjs.org/fixture.tgz',
      },
    });
    await cache.process(job.id);
    const row = await db.cachedArtifact.findUniqueOrThrow({
      where: {id: job.id},
    });
    expect(row.status).toBe('ready');
    expect(row.fallbackCount).toBe(1);
    expect(await readFile(cache.path(job.id))).toEqual(payload);
  });
  it('rejects a valid transfer whose bytes fail the upstream hash', async () => {
    const job = await prepare();
    await db.cachedArtifact.update({
      where: {id: job.id},
      data: {
        expectedHash: 'sha512-' + Buffer.alloc(64).toString('base64'),
        upstreamUrl: 'https://registry.npmjs.org/fixture.tgz',
      },
    });
    await cache.process(job.id);
    expect(
      (await db.cachedArtifact.findUniqueOrThrow({where: {id: job.id}})).status,
    ).toBe('failed');
    await expect(cache.file(job.id)).rejects.toThrow();
  });
  it('evicts old idle files without deleting recently used files', async () => {
    const job = await prepare();
    await cache.process(job.id);
    await db.cachedArtifact.update({
      where: {id: job.id},
      data: {lastAccessedAt: new Date(Date.now() - 120000)},
    });
    const limit = config.CACHE_MAX_BYTES;
    config.CACHE_MAX_BYTES = payload.length;
    try {
      await cache.evict(payload.length, 'another-artifact');
      expect(
        await db.cachedArtifact.findUnique({where: {id: job.id}}),
      ).toBeNull();
    } finally {
      config.CACHE_MAX_BYTES = limit;
    }
  });
});
