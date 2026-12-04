import {Inject, Injectable} from '@nestjs/common';
import {
  parseMarketIndex,
  type MarketSource,
} from '@deepseek-ai/dsh-plugin-market-index';
import {Database} from './database.js';
import {config} from './config.js';
import {fingerprint} from './market.js';

@Injectable()
export class IndexService {
  constructor(@Inject(Database) private readonly db: Database) {}

  async generate(mirror = false) {
    const rows = await this.db.plugin.findMany({
      where: {active: true, source: {enabled: true}},
      include: {
        source: true,
        versions: {where: {active: true}, include: {artifact: true}},
      },
      orderBy: [{source: {priority: 'asc'}}, {packageName: 'asc'}, {id: 'asc'}],
    });
    const packages = new Map<
      string,
      {
        name: string;
        title: string;
        description: string;
        author?: string;
        metadata: {keywords: string[]};
        versions: {
          version: string;
          publishTimestamp: number;
          source: MarketSource;
          engines?: {dsh: string};
        }[];
      }
    >();
    for (const row of rows) {
      if (!row.versions.length) continue;
      let entry = packages.get(row.packageName);
      if (!entry) {
        entry = {
          name: row.packageName,
          title: row.title,
          description: row.description,
          ...(row.author ? {author: row.author} : {}),
          metadata: {keywords: row.tags},
          versions: [],
        };
        packages.set(row.packageName, entry);
      }
      const present = new Set(entry.versions.map(v => v.version));
      for (const v of row.versions) {
        if (present.has(v.version)) continue;
        let source = v.installSource as unknown as MarketSource;
        if (mirror && source.type === 'npm' && v.artifact?.status === 'ready')
          source = {type: 'npm', registry: `${config.PUBLIC_URL}/npm`};
        entry.versions.push({
          version: v.version,
          publishTimestamp: Math.floor(v.publishedAt.getTime() / 1000),
          source,
          ...(v.dshEngine ? {engines: {dsh: v.dshEngine}} : {}),
        });
        present.add(v.version);
      }
    }
    const index = {
      format: 1,
      title: {en: 'Feichuan DSH Market', zh: '飞船 DSH 插件市场'},
      description: {
        en: 'Locally indexed, traceable DSH bundles.',
        zh: '从真实公开来源同步，提供可追溯的版本和安装来源。',
      },
      plugins: [...packages.values()],
    };
    parseMarketIndex(index, `${config.PUBLIC_URL}/marketplace.json`);
    return {index, etag: `"${fingerprint(index)}"`};
  }
}
