import {describe, expect, it, vi} from 'vitest';
import {Catalog} from '../../src/catalog.js';
import type {Database} from '../../src/database.js';

describe('public catalog response boundaries', () => {
  it('returns only the public source summary', async () => {
    const source = {
      id: 'source-id',
      name: 'Public source',
      url: 'https://registry.npmjs.org/example',
      kind: 'npm',
      enabled: true,
      priority: 10,
      maxEntries: 300,
      etag: 'private-etag',
      lastModified: 'private-modified-header',
      lastSuccessfulAt: new Date('2026-12-01T00:00:00.000Z'),
      _count: {plugins: 4},
      syncs: [{error: 'private diagnostic', cursor: 12}],
    };
    const db = {
      source: {findMany: vi.fn().mockResolvedValue([source])},
    } as unknown as Database;

    await expect(new Catalog(db).sources()).resolves.toEqual([
      {
        id: 'source-id',
        name: 'Public source',
        url: 'https://registry.npmjs.org/example',
        kind: 'npm',
        lastSuccessfulAt: source.lastSuccessfulAt,
        pluginCount: 4,
      },
    ]);
  });

  it('does not include cache capacity or hit metrics in public statistics', async () => {
    const db = {
      plugin: {count: vi.fn().mockResolvedValue(3)},
      pluginVersion: {count: vi.fn().mockResolvedValue(7)},
      source: {count: vi.fn().mockResolvedValue(2)},
      syncRecord: {findFirst: vi.fn().mockResolvedValue({finishedAt: null})},
      cachedArtifact: {aggregate: vi.fn()},
    } as unknown as Database;

    const result = await new Catalog(db).stats();
    expect(result).toMatchObject({plugins: 3, versions: 7, sources: 2});
    expect(result).not.toHaveProperty('cachedBytes');
    expect(result).not.toHaveProperty('cacheHits');
    expect(db.cachedArtifact.aggregate).not.toHaveBeenCalled();
  });
});
