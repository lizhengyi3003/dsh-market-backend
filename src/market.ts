import {createHash} from 'node:crypto';
import {
  parseMarketIndex,
  type MarketSource,
} from '@deepseek-ai/dsh-plugin-market-index';
import {Prisma} from '@prisma/client';
import semver from 'semver';

export const DSH_VERSION = '0.2.2-rc.5';

export interface NormalizedVersion {
  version: string;
  publishedAt: string;
  installSource: MarketSource;
  dshEngine?: string;
  integrity?: string;
  tarballUrl?: string;
}

export interface NormalizedPlugin {
  upstreamId: string;
  packageName: string;
  title: string;
  description: string;
  author?: string;
  homepage?: string;
  repository?: {url: string; directory?: string};
  tags: string[];
  category?: string;
  versions: NormalizedVersion[];
  contentHash: string;
}

function localized(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return String(obj.zh || obj['zh-cn'] || obj.en || '');
  }
  return '';
}

export function fingerprint(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function normalizeIndex(
  raw: unknown,
  url: string,
  maxEntries: number,
): NormalizedPlugin[] {
  const index = parseMarketIndex(raw, url);
  return index.plugins.slice(0, maxEntries).map(plugin => {
    const value = {
      upstreamId: plugin.name,
      packageName: plugin.name,
      title: localized(plugin.title) || plugin.name,
      description: localized(plugin.description),
      author: plugin.author,
      homepage: plugin.homepage,
      repository: plugin.repository,
      category: plugin.metadata.category,
      tags: [
        ...new Set([
          ...(plugin.metadata.keywords || []),
          ...(plugin.metadata.labels || []),
        ]),
      ].sort(),
      versions: plugin.versions.map(v => ({
        version: v.version,
        publishedAt: new Date(v.publishTimestamp * 1000).toISOString(),
        installSource: v.source,
        dshEngine: v.engines?.dsh,
      })),
    };
    return {...value, contentHash: fingerprint(value)};
  });
}

export function normalizeNpm(raw: unknown, url: string): NormalizedPlugin[] {
  const doc = raw as {
    name?: string;
    versions?: Record<string, Record<string, unknown>>;
    time?: Record<string, string>;
  };
  if (!doc.name || !doc.versions || !doc.time)
    throw new Error('npm 元数据缺少包名、版本或发布时间。');
  const versions = Object.entries(doc.versions)
    .filter(([version, manifest]) => {
      const dsh = manifest.dsh as {bundle?: unknown} | undefined;
      return (
        semver.valid(version) &&
        dsh?.bundle &&
        !manifest.private &&
        !manifest.deprecated
      );
    })
    .sort(([a], [b]) => semver.rcompare(a, b));
  if (!versions.length)
    throw new Error('该 npm 包没有可追溯的 DSH bundle 版本。');
  const latest = versions[0]![1];
  const repository = latest.repository as
    {url?: string; directory?: string} | string | undefined;
  const repoUrl = typeof repository === 'string' ? repository : repository?.url;
  const value = {
    upstreamId: doc.name,
    packageName: doc.name,
    title:
      typeof latest.displayName === 'string' ? latest.displayName : doc.name,
    description:
      typeof latest.description === 'string' ? latest.description : '',
    author:
      typeof latest.author === 'string'
        ? latest.author
        : (latest.author as {name?: string} | undefined)?.name,
    homepage: typeof latest.homepage === 'string' ? latest.homepage : undefined,
    repository: repoUrl
      ? {url: repoUrl.replace(/^git\+/, '').replace(/\.git$/, '')}
      : undefined,
    tags: Array.isArray(latest.keywords)
      ? latest.keywords.filter((x): x is string => typeof x === 'string').sort()
      : [],
    versions: versions.map(([version, manifest]): NormalizedVersion => {
      const time = doc.time![version];
      if (!time || !Number.isFinite(Date.parse(time)))
        throw new Error(`版本 ${version} 缺少真实发布时间。`);
      const dist = manifest.dist as {integrity?: string; tarball?: string};
      return {
        version,
        publishedAt: new Date(time).toISOString(),
        installSource: {type: 'npm', registry: new URL(url).origin},
        dshEngine: (manifest.engines as {dsh?: string} | undefined)?.dsh,
        integrity: dist.integrity,
        tarballUrl: dist.tarball,
      };
    }),
  };
  // Enforce package names, sources, SemVer and uniqueness using the same parser as DSH.
  parseMarketIndex(
    {
      format: 1,
      title: 'npm',
      plugins: [
        {
          name: value.packageName,
          versions: value.versions.map(v => ({
            version: v.version,
            publishTimestamp: Math.floor(Date.parse(v.publishedAt) / 1000),
            source: v.installSource,
          })),
        },
      ],
    },
    url,
  );
  return [{...value, contentHash: fingerprint(value)}];
}

export function jsonValue(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
}

export function compatibility(
  engine: string | null,
): 'unknown' | 'compatible' | 'incompatible' {
  if (!engine) return 'unknown';
  try {
    return semver.satisfies(DSH_VERSION, engine, {includePrerelease: true})
      ? 'compatible'
      : 'incompatible';
  } catch {
    return 'unknown';
  }
}
