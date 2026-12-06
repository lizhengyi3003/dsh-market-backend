import {describe, expect, it, vi} from 'vitest';
import {AdminOverview} from '../../src/admin-overview.js';
import {AdminController} from '../../src/controllers/admin.js';
import type {Database} from '../../src/database.js';
import type {Catalog} from '../../src/catalog.js';
import {permissionsForRole} from '../../src/permissions.js';

function fixture() {
  const db = {
    source: {
      count: vi.fn().mockResolvedValue(0),
      findMany: vi.fn().mockResolvedValue([]),
    },
    syncRecord: {
      groupBy: vi.fn().mockResolvedValue([]),
      findMany: vi.fn().mockResolvedValue([]),
    },
    cachedArtifact: {
      groupBy: vi.fn().mockResolvedValue([]),
      aggregate: vi.fn().mockResolvedValue({_sum: {size: null, hits: null}}),
    },
    user: {count: vi.fn().mockResolvedValue(0)},
    auditLog: {findMany: vi.fn().mockResolvedValue([])},
  };
  const catalog = {
    stats: vi.fn().mockResolvedValue({
      plugins: 0,
      versions: 0,
      sources: 0,
      lastSuccessfulAt: null,
    }),
  };
  return {
    db,
    service: new AdminOverview(
      db as unknown as Database,
      catalog as unknown as Catalog,
    ),
  };
}

describe('permission-scoped administration overview', () => {
  it('does not query user or audit data for an operator', async () => {
    const {db, service} = fixture();
    const result = await service.get(permissionsForRole('operator'));
    expect(result.users).toBeNull();
    expect(result.audit).toBeNull();
    expect(db.user.count).not.toHaveBeenCalled();
    expect(db.auditLog.findMany).not.toHaveBeenCalled();
    expect(result.sync?.successRate24h).toBeNull();
  });
  it('skips all private sections when their permissions are absent', async () => {
    const {db, service} = fixture();
    const result = await service.get([]);
    expect([
      result.sources,
      result.sync,
      result.cache,
      result.users,
      result.audit,
    ]).toEqual([null, null, null, null, null]);
    expect(db.source.count).not.toHaveBeenCalled();
    expect(db.syncRecord.groupBy).not.toHaveBeenCalled();
    expect(db.cachedArtifact.aggregate).not.toHaveBeenCalled();
  });
  it('uses aggregate totals rather than the bounded recent records', async () => {
    const {db, service} = fixture();
    db.cachedArtifact.groupBy.mockResolvedValue([
      {status: 'ready', _count: {_all: 135}},
    ] as never);
    db.cachedArtifact.aggregate.mockResolvedValue({
      _sum: {size: 9007199254740993n, hits: 240},
    } as never);
    db.syncRecord.groupBy
      .mockResolvedValueOnce([{status: 'running', _count: {_all: 45}}] as never)
      .mockResolvedValueOnce([
        {status: 'succeeded', _count: {_all: 3}},
        {status: 'failed', _count: {_all: 1}},
      ] as never);
    const result = await service.get(permissionsForRole('admin'));
    expect(result.cache).toMatchObject({
      ready: 135,
      usedBytes: '9007199254740993',
      hits: 240,
    });
    expect(result.sync).toMatchObject({
      running: 45,
      successRate24h: 75,
      failed24h: 1,
      items: [],
    });
    expect(db.syncRecord.findMany).toHaveBeenCalledWith(
      expect.objectContaining({take: 5}),
    );
    expect(db.source.findMany).toHaveBeenCalledWith(
      expect.objectContaining({take: 6}),
    );
  });
  it('does not turn database errors into a healthy zero summary', async () => {
    const {db, service} = fixture();
    db.cachedArtifact.aggregate.mockRejectedValue(
      new Error('database unavailable'),
    );
    await expect(service.get(permissionsForRole('admin'))).rejects.toThrow(
      'database unavailable',
    );
  });
  it('requires an authenticated management identity before serving the summary', async () => {
    const get = vi.fn();
    const require = vi
      .fn()
      .mockRejectedValueOnce(new Error('unauthenticated'))
      .mockResolvedValueOnce({permissions: []});
    const controller = Object.assign(Object.create(AdminController.prototype), {
      auth: {require},
      overview: {get},
    }) as AdminController;
    await expect(controller.getOverview({} as never)).rejects.toThrow(
      'unauthenticated',
    );
    await expect(controller.getOverview({} as never)).rejects.toThrow(
      '当前账户没有管理权限',
    );
    expect(get).not.toHaveBeenCalled();
  });
});
