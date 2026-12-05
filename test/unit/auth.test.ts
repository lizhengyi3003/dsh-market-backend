import {describe, expect, it, vi} from 'vitest';
import {Auth} from '../../src/auth.js';
import type {Database} from '../../src/database.js';

function fixture(role: 'admin' | 'operator' | 'auditor' | null) {
  const token = 'permission-test-session';
  const session = role
    ? {
        userId: 'user-1',
        expiresAt: new Date(Date.now() + 60_000),
        user: {id: 'user-1', email: `${role}@example.com`, role},
      }
    : {userId: null, expiresAt: new Date(Date.now() + 60_000), user: null};
  const db = {
    adminSession: {findUnique: vi.fn().mockResolvedValue(session)},
    user: {count: vi.fn().mockResolvedValue(role ? 1 : 0)},
  } as unknown as Database;
  const auth = new Auth(db);
  const request = {
    headers: {},
    cookies: {dsh_admin: token},
  } as never;
  return {auth, request, token, session};
}

describe('administrator permissions', () => {
  it('grants operators only their assigned operational permissions', async () => {
    const {auth, request} = fixture('operator');
    await expect(auth.require(request, 'sync.run')).resolves.toMatchObject({
      userId: 'user-1',
      bootstrap: false,
    });
    await expect(auth.require(request, 'users.manage')).rejects.toThrow(
      '当前账户没有执行此操作的权限。',
    );
  });

  it('limits auditor sessions to read operations and identifies their owner', async () => {
    const {auth, request} = fixture('auditor');
    await expect(auth.require(request, 'audit.read')).resolves.toMatchObject({
      email: 'auditor@example.com',
    });
    await expect(auth.require(request, 'cache.manage')).rejects.toThrow();
  });

  it('allows the bootstrap session to manage roles only before the first administrator exists', async () => {
    const {auth, request} = fixture(null);
    await expect(auth.require(request, 'users.manage')).resolves.toMatchObject({
      bootstrap: true,
      permissions: ['users.manage'],
    });
    await expect(auth.require(request, 'sync.read')).rejects.toThrow();
  });

  it('rejects missing and expired sessions', async () => {
    const {auth, request, token} = fixture('admin');
    const missing = {...request, cookies: {}};
    await expect(auth.require(missing, 'sync.read')).rejects.toThrow();
    const expiredDb = {
      adminSession: {
        findUnique: vi.fn().mockResolvedValue({
          userId: 'user-1',
          expiresAt: new Date(Date.now() - 1000),
          user: {id: 'user-1', email: 'admin@example.com', role: 'admin'},
        }),
      },
      user: {count: vi.fn()},
    } as unknown as Database;
    await expect(
      new Auth(expiredDb).require(
        {...request, cookies: {dsh_admin: token}},
        'sync.read',
      ),
    ).rejects.toThrow();
  });
});
