import {expect, it, vi} from 'vitest';
import {createApp} from '../../src/app.js';
import {Database} from '../../src/database.js';
import {Queue} from '../../src/queue.js';
import {config} from '../../src/config.js';

it('preserves 429 and Retry-After when the auth rate limit is reached', async () => {
  const lifecycle = [
    vi.spyOn(Database.prototype, 'onModuleInit').mockResolvedValue(undefined),
    vi.spyOn(Queue.prototype, 'onModuleInit').mockResolvedValue(undefined),
    vi.spyOn(Queue.prototype, 'onModuleDestroy').mockResolvedValue(undefined),
  ];
  try {
    const {app} = await createApp(false);
    try {
      await app.init();
      const http = app.getHttpAdapter().getInstance();
      for (let i = 0; i < 150; i++) {
        const reply = await http.inject({
          method: 'POST',
          url: '/api/v1/identity/login',
          headers: {origin: new URL(config.PUBLIC_URL).origin},
          payload: {},
        });
        expect(reply.statusCode).toBe(400);
      }
      const limited = await http.inject({
        method: 'POST',
        url: '/api/v1/identity/login',
        headers: {origin: new URL(config.PUBLIC_URL).origin},
        payload: {},
      });
      expect(limited.statusCode).toBe(429);
      expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
      expect(limited.json()).toMatchObject({statusCode: 429});
      expect((await http.inject('/healthz')).statusCode).toBe(200);
    } finally {
      await app.close();
    }
  } finally {
    for (const spy of lifecycle) spy.mockRestore();
  }
});
