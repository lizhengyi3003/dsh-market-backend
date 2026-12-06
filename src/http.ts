import {lookup} from 'node:dns/promises';
import {isIP} from 'node:net';
import {setTimeout as delay} from 'node:timers/promises';
import {config, upstreamHosts} from './config.js';

export class UpstreamError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

export function isPrivateAddress(ip: string): boolean {
  return (
    /^(127\.|10\.|192\.168\.|169\.254\.|0\.|(22[4-9]|23\d|24\d|25[0-5])\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|198\.(1[89])\.|192\.0\.0\.)/.test(
      ip,
    ) ||
    ip === '::1' ||
    ip === '::' ||
    /^(f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]|ff[0-9a-f]{2}):/i.test(ip) ||
    ip.toLowerCase().startsWith('::ffff:')
  );
}

export async function validateUpstream(raw: string): Promise<URL> {
  const url = new URL(raw);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.hash ||
    url.port
  ) {
    throw new UpstreamError('来源必须是无凭据的标准 HTTPS 地址。', false);
  }
  if (!upstreamHosts.has(url.hostname) || isIP(url.hostname)) {
    throw new UpstreamError('来源域名不在管理员配置的允许列表中。', false);
  }
  const addresses = await lookup(url.hostname, {all: true});
  if (!addresses.length || addresses.some(x => isPrivateAddress(x.address))) {
    throw new UpstreamError('来源不能解析到本地或私有地址。', false);
  }
  return url;
}

export interface FetchMetrics {
  requestCount: number;
  receivedBytes: number;
  retries: number;
}

export async function fetchUpstream(
  url: string,
  headers: Record<string, string> = {},
  metrics?: FetchMetrics,
): Promise<Response> {
  await validateUpstream(url);
  for (let attempt = 0; ; attempt++) {
    try {
      if (metrics) metrics.requestCount++;
      const response = await fetch(url, {
        headers: {
          'User-Agent': 'DSH-Market/1.0 (source synchronization)',
          ...headers,
        },
        redirect: 'error',
        signal: AbortSignal.timeout(config.UPSTREAM_TIMEOUT_MS),
      });
      if (response.status === 304) return response;
      if (!response.ok) {
        await response.body?.cancel();
        throw new UpstreamError(
          `上游返回 HTTP ${response.status}。`,
          response.status === 429 || response.status >= 500,
        );
      }
      return response;
    } catch (error) {
      if (attempt >= 2 || (error instanceof UpstreamError && !error.retryable))
        throw error;
      if (metrics) metrics.retries++;
      await delay(300 * 2 ** attempt + Math.floor(Math.random() * 100));
    }
  }
}

export async function readBounded(
  response: Response,
  maxBytes = 48 * 1024 * 1024,
  metrics?: FetchMetrics,
): Promise<Buffer> {
  if (Number(response.headers.get('content-length') || 0) > maxBytes) {
    await response.body?.cancel();
    throw new UpstreamError('上游响应超过大小限制。', false);
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (!response.body) throw new UpstreamError('上游未返回响应内容。', false);
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (metrics) metrics.receivedBytes += chunk.byteLength;
    if (size > maxBytes)
      throw new UpstreamError('上游响应超过大小限制。', false);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
