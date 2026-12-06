import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import {AdminOverview} from '../../src/admin-overview.js';
import {Catalog} from '../../src/catalog.js';
import {Database} from '../../src/database.js';
import {permissionsForRole} from '../../src/permissions.js';

const db = new Database();
const service = new AdminOverview(db, new Catalog(db));
beforeAll(() => db.$connect());
afterAll(() => db.$disconnect());

describe('administrative summary database contract', () => {
  it('matches full database aggregates and returns bounded record summaries', async () => {
    const result = await service.get(permissionsForRole('admin'));
    expect(result.sources?.total).toBe(await db.source.count());
    expect(result.users?.total).toBe(await db.user.count());
    expect(result.cache?.ready).toBe(
      await db.cachedArtifact.count({where: {status: 'ready'}}),
    );
    expect(result.sync?.running).toBe(
      await db.syncRecord.count({where: {status: 'running'}}),
    );
    expect(result.sync?.items.length).toBeLessThanOrEqual(5);
    expect(result.sources?.items.length).toBeLessThanOrEqual(6);
    expect(result.audit?.items.length).toBeLessThanOrEqual(5);
    expect(JSON.stringify(result)).not.toMatch(
      /storagePath|passwordHash|tokenHash|expectedHash|snapshotId/,
    );
  });
  it('returns only the sections allowed for the current role', async () => {
    const operator = await service.get(permissionsForRole('operator'));
    expect(operator.users).toBeNull();
    expect(operator.audit).toBeNull();
    expect(operator.sync).not.toBeNull();
    const auditor = await service.get(permissionsForRole('auditor'));
    expect(auditor.users).toBeNull();
    expect(auditor.audit).not.toBeNull();
  });
});
