import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {Prisma} from '@prisma/client';
import {z} from 'zod';
import {Database} from './database.js';
import {Queue} from './queue.js';
import {dataDir, safeError} from './config.js';
import {fetchUpstream, readBounded, type FetchMetrics} from './http.js';
import {
  jsonValue,
  normalizeIndex,
  normalizeNpm,
  type NormalizedPlugin,
} from './market.js';

export const syncInput = z.object({
  source_id: z.uuid(),
  mode: z.enum(['full', 'incremental']).default('incremental'),
});
const metrics = (): FetchMetrics => ({
  requestCount: 0,
  receivedBytes: 0,
  retries: 0,
});

@Injectable()
export class SyncService {
  constructor(
    @Inject(Database) readonly db: Database,
    @Inject(Queue) private readonly queue: Queue,
  ) {}

  async trigger(input: unknown, actorId: string | null = null) {
    const q = syncInput.parse(input);
    const source = await this.db.source.findUnique({where: {id: q.source_id}});
    if (!source?.enabled)
      throw new NotFoundException('同步来源不存在或已停用。');
    const row = await this.db.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${q.source_id}))`;
      const running = await tx.syncRecord.findFirst({
        where: {sourceId: source.id, status: {in: ['queued', 'running']}},
      });
      if (running) return {...running, deduplicated: true};
      const created = await tx.syncRecord.create({
        data: {sourceId: source.id, mode: q.mode},
      });
      return {...created, deduplicated: false};
    });
    if (!row.deduplicated) {
      await this.queue.send('sync', row.id);
      await this.db.auditLog.create({
        data: {actorId, action: 'sync.trigger', target: row.id},
      });
    }
    return row;
  }

  async status(input: unknown) {
    const q = z
      .object({source_id: z.uuid().optional(), task_id: z.uuid().optional()})
      .parse(input);
    if (q.task_id) {
      const task = await this.db.syncRecord.findUnique({
        where: {id: q.task_id},
        include: {source: true, snapshot: true},
      });
      if (!task) throw new NotFoundException('同步任务不存在。');
      return {items: [task]};
    }
    return {
      items: await this.db.syncRecord.findMany({
        where: q.source_id ? {sourceId: q.source_id} : {},
        orderBy: {createdAt: 'desc'},
        take: 40,
        include: {source: true, snapshot: true},
      }),
    };
  }

  async resume(id: string, actorId: string | null = null) {
    z.uuid().parse(id);
    const row = await this.db.syncRecord.findUnique({where: {id}});
    if (!row) throw new NotFoundException('同步任务不存在。');
    if (!['failed', 'interrupted'].includes(row.status))
      throw new ConflictException('只有失败或中断的任务可以恢复。');
    await this.db.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${row.sourceId}))`;
      const active = await tx.syncRecord.findFirst({
        where: {sourceId: row.sourceId, status: {in: ['queued', 'running']}},
      });
      if (active) throw new ConflictException('该来源已有运行任务。');
      await tx.syncRecord.update({
        where: {id},
        data: {status: 'queued', error: null, finishedAt: null},
      });
    });
    await this.queue.send('sync', id);
    await this.db.auditLog.create({
      data: {actorId, action: 'sync.resume', target: id},
    });
    return {id, status: 'queued'};
  }

  async process(id: string): Promise<void> {
    const claimed = await this.db.syncRecord.updateMany({
      where: {id, status: 'queued'},
      data: {status: 'running', startedAt: new Date(), heartbeatAt: new Date()},
    });
    if (!claimed.count) return;
    let task = await this.db.syncRecord.findUniqueOrThrow({
      where: {id},
      include: {source: true, snapshot: true},
    });
    const m = {
      ...metrics(),
      requestCount: task.requestCount,
      receivedBytes: task.receivedBytes,
      retries: task.retries,
    };
    try {
      let raw: unknown;
      let responseHeaders: Headers | undefined;
      if (task.snapshot) {
        raw = JSON.parse(
          await readFile(join(dataDir, task.snapshot.storagePath), 'utf8'),
        );
      } else {
        const headers: Record<string, string> = {};
        if (task.mode === 'incremental') {
          if (task.source.etag) headers['If-None-Match'] = task.source.etag;
          if (task.source.lastModified)
            headers['If-Modified-Since'] = task.source.lastModified;
        }
        const response = await fetchUpstream(task.source.url, headers, m);
        responseHeaders = response.headers;
        if (response.status === 304) {
          const now = new Date();
          const count = await this.db.plugin.count({
            where: {sourceId: task.sourceId, active: true},
          });
          await this.db.$transaction([
            this.db.source.update({
              where: {id: task.sourceId},
              data: {lastSuccessfulAt: now},
            }),
            this.db.plugin.updateMany({
              where: {sourceId: task.sourceId, active: true},
              data: {lastSyncedAt: now},
            }),
            this.db.syncRecord.update({
              where: {id},
              data: {
                status: 'succeeded',
                processed: count,
                total: count,
                unchanged: count,
                finishedAt: now,
                ...m,
              },
            }),
          ]);
          return;
        }
        const buffer = await readBounded(response, undefined, m);
        raw = JSON.parse(buffer.toString('utf8'));
        const hash = createHash('sha256').update(buffer).digest('hex');
        const filename = `${hash}.json`;
        // The digest fixes the filename independently of the upstream URL.
        const relative = `snapshots/${filename}`;
        const snapshotDirectory = join(dataDir, 'snapshots');
        await mkdir(snapshotDirectory, {recursive: true});
        await writeFile(join(snapshotDirectory, filename), buffer);
        const snapshot = await this.db.sourceSnapshot.create({
          data: {
            sourceId: task.sourceId,
            sha256: hash,
            byteSize: buffer.byteLength,
            storagePath: relative,
            originUrl: task.source.url,
          },
        });
        task = await this.db.syncRecord.update({
          where: {id},
          data: {snapshotId: snapshot.id, ...m},
          include: {source: true, snapshot: true},
        });
      }
      const parsed =
        task.source.kind === 'npm'
          ? normalizeNpm(raw, task.source.url)
          : normalizeIndex(raw, task.source.url, task.source.maxEntries);
      if (task.source.kind === 'index')
        await this.enrich(id, task.sourceId, parsed, task.mode, m);
      await this.db.syncRecord.update({
        where: {id},
        data: {...m, heartbeatAt: new Date()},
      });
      await this.stage(id, parsed, task.cursor);
      await this.publish(id, parsed, responseHeaders);
    } catch (error) {
      await this.db.syncRecord.update({
        where: {id},
        data: {
          status: 'failed',
          finishedAt: new Date(),
          error: safeError(error),
          ...m,
        },
      });
    }
  }

  /** Resolves npm manifests only for changed entries, preserving checkpointed work. */
  async enrich(
    id: string,
    sourceId: string,
    entries: NormalizedPlugin[],
    mode: string,
    m: FetchMetrics,
  ): Promise<void> {
    const existing = await this.db.plugin.findMany({
      where: {sourceId},
      select: {upstreamId: true, contentHash: true, active: true},
    });
    const hashes = new Map(existing.map(p => [p.upstreamId, p]));
    const staged = new Map(
      (await this.db.stagedPlugin.findMany({where: {syncId: id}})).map(p => [
        p.upstreamId,
        p.payload,
      ]),
    );
    for (const entry of entries) {
      const saved = staged.get(entry.upstreamId);
      if (saved) {
        Object.assign(entry, saved);
        continue;
      }
      const old = hashes.get(entry.upstreamId);
      if (
        mode !== 'full' &&
        old?.active &&
        old.contentHash === entry.contentHash
      )
        continue;
      for (const version of entry.versions) {
        if (version.installSource.type !== 'npm') continue;
        const registry =
          version.installSource.registry || 'https://registry.npmjs.org';
        const response = await fetchUpstream(
          `${registry}/${encodeURIComponent(entry.packageName)}/${encodeURIComponent(version.version)}`,
          {},
          m,
        );
        const manifest = JSON.parse(
          (await readBounded(response, 4 * 1024 * 1024, m)).toString(),
        ) as {
          name?: string;
          version?: string;
          dsh?: {bundle?: unknown};
          engines?: {dsh?: string};
          dist?: {integrity?: string; tarball?: string};
        };
        if (
          manifest.name !== entry.packageName ||
          manifest.version !== version.version ||
          !manifest.dsh?.bundle
        )
          throw new Error(
            `npm 来源与声明的 DSH bundle 不一致：${entry.packageName}@${version.version}`,
          );
        version.integrity = manifest.dist?.integrity;
        version.tarballUrl = manifest.dist?.tarball;
        version.dshEngine = manifest.engines?.dsh;
      }
    }
  }

  async stage(
    id: string,
    entries: NormalizedPlugin[],
    cursor = 0,
  ): Promise<void> {
    await this.db.syncRecord.update({
      where: {id},
      data: {total: entries.length},
    });
    for (let start = cursor; start < entries.length; start += 25) {
      const batch = entries.slice(start, start + 25);
      await this.db.$transaction([
        ...batch.map(p =>
          this.db.stagedPlugin.upsert({
            where: {syncId_upstreamId: {syncId: id, upstreamId: p.upstreamId}},
            create: {
              syncId: id,
              upstreamId: p.upstreamId,
              payload: jsonValue(p),
            },
            update: {payload: jsonValue(p)},
          }),
        ),
        this.db.syncRecord.update({
          where: {id},
          data: {
            cursor: Math.min(start + 25, entries.length),
            processed: Math.min(start + 25, entries.length),
            heartbeatAt: new Date(),
          },
        }),
      ]);
    }
  }

  async publish(
    id: string,
    entries: NormalizedPlugin[],
    headers?: Headers,
  ): Promise<void> {
    const task = await this.db.syncRecord.findUniqueOrThrow({where: {id}});
    const existing = await this.db.plugin.findMany({
      where: {sourceId: task.sourceId},
      select: {upstreamId: true, contentHash: true, active: true},
    });
    const byKey = new Map(existing.map(p => [p.upstreamId, p]));
    const present = new Set(entries.map(p => p.upstreamId));
    let added = 0;
    let updated = 0;
    let unchanged = 0;
    const now = new Date();
    await this.db.$transaction(
      async tx => {
        for (const entry of entries) {
          const old = byKey.get(entry.upstreamId);
          if (
            old?.contentHash === entry.contentHash &&
            old.active &&
            task.mode !== 'full'
          ) {
            unchanged++;
            continue;
          }
          if (old) updated++;
          else added++;
          const {versions, repository, ...fields} = entry;
          const data = {
            ...fields,
            sourceId: task.sourceId,
            active: true,
            lastSyncedAt: now,
            repository: repository ? jsonValue(repository) : Prisma.DbNull,
          };
          const plugin = await tx.plugin.upsert({
            where: {
              sourceId_upstreamId: {
                sourceId: task.sourceId,
                upstreamId: entry.upstreamId,
              },
            },
            create: data,
            update: data,
          });
          await tx.pluginVersion.updateMany({
            where: {
              pluginId: plugin.id,
              version: {notIn: versions.map(v => v.version)},
            },
            data: {active: false},
          });
          for (const v of versions) {
            const data = {
              ...v,
              publishedAt: new Date(v.publishedAt),
              installSource: jsonValue(v.installSource),
              active: true,
              dshEngine: v.dshEngine || null,
              integrity: v.integrity || null,
              tarballUrl: v.tarballUrl || null,
            };
            await tx.pluginVersion.upsert({
              where: {
                pluginId_version: {pluginId: plugin.id, version: v.version},
              },
              create: {...data, pluginId: plugin.id},
              update: data,
            });
          }
        }
        const removed = existing.filter(
          p => p.active && !present.has(p.upstreamId),
        ).length;
        await tx.plugin.updateMany({
          where: {sourceId: task.sourceId, upstreamId: {notIn: [...present]}},
          data: {active: false},
        });
        await tx.plugin.updateMany({
          where: {sourceId: task.sourceId, active: true},
          data: {lastSyncedAt: now},
        });
        await tx.source.update({
          where: {id: task.sourceId},
          data: {
            lastSuccessfulAt: now,
            ...(headers
              ? {
                  etag: headers.get('etag'),
                  lastModified: headers.get('last-modified'),
                }
              : {}),
          },
        });
        await tx.syncRecord.update({
          where: {id},
          data: {
            status: 'succeeded',
            added,
            updated,
            unchanged,
            removed,
            processed: entries.length,
            total: entries.length,
            finishedAt: now,
            heartbeatAt: now,
            error: null,
          },
        });
      },
      {timeout: 120000, maxWait: 15000},
    );
  }
}
