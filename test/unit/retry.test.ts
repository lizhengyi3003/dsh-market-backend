import {afterEach, describe, expect, it, vi} from 'vitest';
import {fetchUpstream, type FetchMetrics} from '../../src/http.js';
// Transport retries must not depend on DNS or the developer's local proxy.
vi.mock('node:dns/promises', () => ({
  lookup: vi.fn().mockResolvedValue([{address: '104.16.1.35', family: 4}]),
}));
afterEach(() => vi.unstubAllGlobals());
describe('bounded upstream retries', () => {
  it('retries transient transport failures with a finite budget', async () => {
    const request = vi
      .fn()
      .mockRejectedValueOnce(new Error('connection reset'))
      .mockRejectedValueOnce(new Error('connection reset'))
      .mockResolvedValue(new Response('{}'));
    vi.stubGlobal('fetch', request);
    const metrics: FetchMetrics = {
      requestCount: 0,
      receivedBytes: 0,
      retries: 0,
    };
    await fetchUpstream('https://registry.npmjs.org/test-fixture', {}, metrics);
    expect(request).toHaveBeenCalledTimes(3);
    expect(metrics.retries).toBe(2);
  });
  it('does not retry permanent HTTP 404 errors', async () => {
    const request = vi
      .fn()
      .mockResolvedValue(new Response('{}', {status: 404}));
    vi.stubGlobal('fetch', request);
    await expect(
      fetchUpstream('https://registry.npmjs.org/test-fixture'),
    ).rejects.toThrow('404');
    expect(request).toHaveBeenCalledTimes(1);
  });
});
