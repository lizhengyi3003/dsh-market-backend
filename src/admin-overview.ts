import {Inject, Injectable} from '@nestjs/common';
import {Catalog} from './catalog.js';
import {config} from './config.js';
import {Database} from './database.js';
import type {AdminPermission} from './permissions.js';

/** Read-only aggregates are independent of the paginated management lists. */
@Injectable()
export class AdminOverview {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(Catalog) private readonly catalog: Catalog,
  ) {}

  async get(permissions: readonly AdminPermission[]) {
    const now = new Date();
    const since = new Date(now.getTime() - 24 * 3600000);
    const [catalog, sources, sync, cache, users, audit] = await Promise.all([
      this.catalog.stats(),
      permissions.includes('sources.read') ? this.sources() : null,
      permissions.includes('sync.read') ? this.sync(since) : null,
      permissions.includes('cache.read') ? this.cache() : null,
      permissions.includes('users.manage') ? this.users(since) : null,
      permissions.includes('audit.read') ? this.audit() : null,
    ]);
    return {
      generatedAt: now,
      windowStartedAt: since,
      catalog,
      sources,
      sync,
      cache,
      users,
      audit,
    };
  }

  private async sources() {
    const [total, enabled, pending, items] = await Promise.all([
      this.db.source.count(),
      this.db.source.count({where: {enabled: true}}),
      this.db.source.count({where: {enabled: true, lastSuccessfulAt: null}}),
      this.db.source.findMany({
        orderBy: [{priority: 'asc'}, {name: 'asc'}],
        take: 6,
        select: {
          id: true,
          name: true,
          kind: true,
          enabled: true,
          lastSuccessfulAt: true,
          _count: {select: {plugins: {where: {active: true}}}},
          syncs: {
            take: 1,
            orderBy: {createdAt: 'desc'},
            select: {status: true},
          },
        },
      }),
    ]);
    return {
      total,
      enabled,
      pending,
      items: items.map(source => ({
        id: source.id,
        name: source.name,
        kind: source.kind,
        enabled: source.enabled,
        lastSuccessfulAt: source.lastSuccessfulAt,
        plugins: source._count.plugins,
        latestStatus: source.syncs[0]?.status ?? null,
      })),
    };
  }

  private async sync(since: Date) {
    const [active, completed, items] = await Promise.all([
      this.db.syncRecord.groupBy({
        by: ['status'],
        where: {status: {in: ['queued', 'running']}},
        _count: {_all: true},
      }),
      this.db.syncRecord.groupBy({
        by: ['status'],
        where: {
          finishedAt: {gte: since},
          status: {in: ['succeeded', 'failed', 'interrupted']},
        },
        _count: {_all: true},
      }),
      this.db.syncRecord.findMany({
        orderBy: {createdAt: 'desc'},
        take: 5,
        select: {
          id: true,
          status: true,
          processed: true,
          total: true,
          createdAt: true,
          finishedAt: true,
          source: {select: {name: true}},
        },
      }),
    ]);
    const count = (rows: typeof active, status: string) =>
      rows.find(row => row.status === status)?._count._all ?? 0;
    const succeeded = count(completed, 'succeeded');
    const failed = count(completed, 'failed');
    const interrupted = count(completed, 'interrupted');
    const finished = succeeded + failed + interrupted;
    return {
      running: count(active, 'running'),
      queued: count(active, 'queued'),
      succeeded24h: succeeded,
      failed24h: failed,
      interrupted24h: interrupted,
      successRate24h: finished
        ? Math.round((succeeded / finished) * 100)
        : null,
      items: items.map(({source, ...task}) => ({
        ...task,
        sourceName: source.name,
      })),
    };
  }

  private async cache() {
    const [states, totals] = await Promise.all([
      this.db.cachedArtifact.groupBy({by: ['status'], _count: {_all: true}}),
      this.db.cachedArtifact.aggregate({_sum: {size: true, hits: true}}),
    ]);
    const count = (status: string) =>
      states.find(row => row.status === status)?._count._all ?? 0;
    return {
      ready: count('ready'),
      failed: count('failed'),
      queued: count('queued'),
      downloading: count('downloading'),
      usedBytes: (totals._sum.size ?? 0n).toString(),
      maxBytes: config.CACHE_MAX_BYTES,
      hits: totals._sum.hits ?? 0,
    };
  }

  private async users(since: Date) {
    const [total, administrators, registered24h] = await Promise.all([
      this.db.user.count(),
      this.db.user.count({where: {role: 'admin'}}),
      this.db.user.count({where: {createdAt: {gte: since}}}),
    ]);
    return {total, administrators, registered24h};
  }

  private async audit() {
    return {
      items: await this.db.auditLog.findMany({
        orderBy: {createdAt: 'desc'},
        take: 5,
        select: {
          id: true,
          action: true,
          outcome: true,
          createdAt: true,
          actor: {select: {email: true}},
        },
      }),
    };
  }
}
