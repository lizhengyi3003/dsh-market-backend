import {Inject, Injectable, NotFoundException} from '@nestjs/common';
import {Prisma} from '@prisma/client';
import semver from 'semver';
import {z} from 'zod';
import {Database} from './database.js';
import {compatibility, DSH_VERSION} from './market.js';

export const listQuery = z.object({
  keyword: z.string().trim().max(120).default(''),
  tag: z.string().trim().max(100).optional(),
  source_id: z.uuid().optional(),
  page: z.coerce.number().int().min(1).max(10000).default(1),
  page_size: z.coerce.number().int().min(1).max(100).default(12),
  sort: z.enum(['name', 'synced', 'relevance']).default('synced'),
});

@Injectable()
export class Catalog {
  constructor(@Inject(Database) readonly db: Database) {}

  async list(input: unknown) {
    const q = listQuery.parse(input);
    const where: Prisma.PluginWhereInput = {
      active: true,
      ...(q.keyword
        ? {
            OR: ['title', 'description', 'packageName'].map(field => ({
              [field]: {contains: q.keyword, mode: 'insensitive'},
            })),
          }
        : {}),
      ...(q.tag ? {tags: {has: q.tag}} : {}),
      ...(q.source_id ? {sourceId: q.source_id} : {}),
    };
    const [total, rows] = await this.db.$transaction([
      this.db.plugin.count({where}),
      this.db.plugin.findMany({
        where,
        skip: (q.page - 1) * q.page_size,
        take: q.page_size,
        orderBy:
          q.sort === 'name'
            ? [{title: 'asc'}, {id: 'asc'}]
            : [{lastSyncedAt: 'desc'}, {title: 'asc'}, {id: 'asc'}],
        include: {
          source: {
            select: {id: true, name: true, url: true, lastSuccessfulAt: true},
          },
          versions: {
            where: {active: true},
            select: {
              id: true,
              version: true,
              dshEngine: true,
              publishedAt: true,
            },
          },
          _count: {select: {versions: {where: {active: true}}}},
        },
      }),
    ]);
    const items = rows.map(({versions, _count, ...row}) => {
      const ordered = versions.sort((a, b) =>
        semver.rcompare(a.version, b.version),
      );
      const compatible = ordered.filter(
        v => compatibility(v.dshEngine) !== 'incompatible',
      );
      const latest =
        compatible.find(v => !semver.prerelease(v.version)) ||
        compatible[0] ||
        ordered[0];
      return {
        ...row,
        latestVersion: latest
          ? {...latest, compatibility: compatibility(latest.dshEngine)}
          : null,
        versionCount: _count.versions,
      };
    });
    return {
      items,
      total,
      page: q.page,
      pageSize: q.page_size,
      pages: Math.ceil(total / q.page_size),
      dshVersion: DSH_VERSION,
    };
  }

  async detail(id: string) {
    z.uuid().parse(id);
    const row = await this.db.plugin.findFirst({
      where: {id, active: true},
      include: {
        source: true,
        versions: {where: {active: true}, include: {artifact: true}},
      },
    });
    if (!row) throw new NotFoundException('插件不存在或已从来源撤下。');
    return {
      ...row,
      versions: row.versions
        .sort((a, b) => semver.rcompare(a.version, b.version))
        .map(v => ({...v, compatibility: compatibility(v.dshEngine)})),
      dshVersion: DSH_VERSION,
    };
  }

  async tags() {
    return this.db.$queryRaw<
      {tag: string; count: number}[]
    >`SELECT tag, COUNT(*)::int AS count FROM "Plugin", unnest(tags) AS tag WHERE active = true GROUP BY tag ORDER BY count DESC, tag ASC LIMIT 100`;
  }

  async sources() {
    return this.db.source.findMany({
      orderBy: [{priority: 'asc'}, {name: 'asc'}],
      include: {
        _count: {select: {plugins: {where: {active: true}}}},
        syncs: {orderBy: {createdAt: 'desc'}, take: 1},
      },
    });
  }

  async stats() {
    const [plugins, versions, sources, lastSync, cache] = await Promise.all([
      this.db.plugin.count({where: {active: true}}),
      this.db.pluginVersion.count({
        where: {active: true, plugin: {active: true}},
      }),
      this.db.source.count({where: {enabled: true}}),
      this.db.syncRecord.findFirst({
        where: {status: 'succeeded'},
        orderBy: {finishedAt: 'desc'},
        select: {finishedAt: true},
      }),
      this.db.cachedArtifact.aggregate({_sum: {size: true, hits: true}}),
    ]);
    return {
      plugins,
      versions,
      sources,
      lastSuccessfulAt: lastSync?.finishedAt || null,
      cachedBytes: cache._sum.size || 0n,
      cacheHits: cache._sum.hits || 0,
      dshVersion: DSH_VERSION,
      indexFormat: 1,
    };
  }
}
