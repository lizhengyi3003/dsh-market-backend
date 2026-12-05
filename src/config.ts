import 'dotenv/config';
import {resolve} from 'node:path';
import {z} from 'zod';

const schema = z.object({
  NODE_ENV: z
    .enum(['development', 'test', 'production'])
    .default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4311),
  DATABASE_URL: z.string().min(10),
  PUBLIC_URL: z.url().default('http://localhost:4300'),
  DATA_DIR: z.string().default('.data'),
  ADMIN_PASSWORD: z.string().min(20),
  SESSION_SECRET: z.string().min(32),
  SOURCE_HOSTS: z
    .string()
    .default(
      'cdn.dsh.so,registry.npmjs.org,registry.npmmirror.com,raw.githubusercontent.com',
    ),
  AGENT_BASE_URL: z.url().default('https://api.xingchiapi.com/v1'),
  AGENT_MODEL: z.string().default('gpt-6.1-sol'),
  AGENT_API_KEY: z.string().default(''),
  AGENT_TRANSPORT: z.enum(['dsh', 'responses']).default('dsh'),
  SENDPULSE_API_KEY: z.string().default(''),
  SENDPULSE_FROM_EMAIL: z.string().default(''),
  SENDPULSE_FROM_NAME: z.string().default('飞船 DSH 插件市场'),
  CAPTCHA_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform(value => value === 'true'),
  CAPTCHA_SERVICE_URL: z.url().default('http://127.0.0.1:8080'),
  CACHE_MAX_BYTES: z.coerce.number().int().positive().default(1073741824),
  UPSTREAM_TIMEOUT_MS: z.coerce.number().int().min(100).default(15000),
});

export const config = schema.parse(process.env);
export const dataDir = resolve(config.DATA_DIR);
export const upstreamHosts = new Set(
  config.SOURCE_HOSTS.split(',').map(x => x.trim()),
);

/** Remove exact configured secrets, including keys without a known prefix. */
export function redactServerSecrets(value: string): string {
  for (const secret of [
    config.AGENT_API_KEY,
    config.SENDPULSE_API_KEY,
    config.ADMIN_PASSWORD,
    config.SESSION_SECRET,
  ]) {
    if (secret) value = value.replaceAll(secret, '[redacted]');
  }
  return value;
}

/** Removes credentials and internal connection strings from stored errors. */
export function safeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return redactServerSecrets(message)
    .replace(/sk-[A-Za-z0-9_-]+/g, '[redacted]')
    .replace(/postgres(?:ql)?:\/\/\S+/g, '[database]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .slice(0, 500);
}
