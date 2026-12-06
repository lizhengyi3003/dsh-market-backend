import {expect, it, vi} from 'vitest';
import {createApp} from '../../src/app.js';
import {Database} from '../../src/database.js';
import {Queue} from '../../src/queue.js';
import {config} from '../../src/config.js';
import {CacheService} from '../../src/cache.js';

it('protects private reads, sensitive errors and replayable writes at the HTTP boundary', async () => {
  const lifecycle = [
    vi.spyOn(Database.prototype, 'onModuleInit').mockResolvedValue(undefined),
    vi.spyOn(Queue.prototype, 'onModuleInit').mockResolvedValue(undefined),
    vi.spyOn(Queue.prototype, 'onModuleDestroy').mockResolvedValue(undefined),
    vi
      .spyOn(CacheService.prototype, 'file')
      .mockRejectedValue(new Error('Unexpected artifact lookup')),
  ];
  const {app} = await createApp(false);
  try {
    await app.init();
    const http = app.getHttpAdapter().getInstance();
    for (const url of [
      '/api/v1/admin/users',
      '/api/v1/admin/sources',
      '/api/v1/admin/sync/status',
      '/api/v1/admin/cache',
      '/api/v1/admin/audit',
      '/api/v1/admin/overview',
    ]) {
      const response = await http.inject(url);
      expect(response.statusCode).toBe(401);
      expect(response.headers['cache-control']).toBe('private, no-store');
    }
    const malformed = await http.inject({
      method: 'POST',
      url: '/api/v1/identity/login',
      payload: {email: [], password: []},
    });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.headers['cache-control']).toBe('private, no-store');
    const replay = await http.inject({
      method: 'POST',
      url: '/api/v1/identity/login',
      headers: {'early-data': '1'},
      payload: {},
    });
    expect(replay.statusCode).toBe(425);
    const crossSite = await http.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: {
        origin: 'https://untrusted.example',
        'sec-fetch-site': 'cross-site',
      },
    });
    expect(crossSite.statusCode).toBe(403);
    const logout = await http.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: {origin: new URL(config.PUBLIC_URL).origin},
    });
    expect(logout.statusCode).toBe(200);
    for (const url of [
      '/api/v1/cache',
      '/api/v1/sync/status',
      '/npm/tarballs/%2e%2e%2fetc%2fpasswd.tgz',
      '/npm/tarballs/not-a-uuid.tgz',
      '/npm/tarballs/11111111-1111-4111-8111-111111111111.zip',
    ])
      expect((await http.inject(url)).statusCode).toBe(404);
    expect(CacheService.prototype.file).not.toHaveBeenCalled();
  } finally {
    await app.close();
    for (const spy of lifecycle) spy.mockRestore();
  }
});
