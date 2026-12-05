import {Injectable, ServiceUnavailableException} from '@nestjs/common';
import {z} from 'zod';
import {config} from './config.js';

const imageData = z
  .string()
  .max(2_000_000)
  .regex(/^data:image\/(?:jpeg|png);base64,[A-Za-z0-9+/=]+$/);
const MAX_PROVIDER_RESPONSE_BYTES = 4_100_000;
const positiveSize = z.coerce.number().int().min(1).max(1024);
const challengeResponse = z.object({
  code: z.literal(200),
  data: z.object({
    captcha_key: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/),
    master_image_base64: imageData,
    thumb_image_base64: imageData,
    master_width: positiveSize,
    master_height: positiveSize,
    thumb_width: positiveSize,
    thumb_height: positiveSize,
  }),
});

async function readJson(response: Response): Promise<unknown> {
  const contentLength = response.headers.get('content-length');
  if (contentLength !== null) {
    const length = Number(contentLength);
    if (
      !Number.isSafeInteger(length) ||
      length < 0 ||
      length > MAX_PROVIDER_RESPONSE_BYTES
    ) {
      await response.body?.cancel();
      throw new Error('Captcha provider response is too large.');
    }
  }

  if (!response.body) throw new Error('Captcha provider response is empty.');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_PROVIDER_RESPONSE_BYTES) {
        await reader.cancel();
        throw new Error('Captcha provider response is too large.');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(
    Buffer.concat(
      chunks.map(chunk => Buffer.from(chunk)),
      size,
    ).toString('utf8'),
  ) as unknown;
}

/** Adapts the private Go captcha service without exposing its solution data. */
@Injectable()
export class BehaviorCaptchaService {
  async getChallenge() {
    if (!config.CAPTCHA_ENABLED)
      throw new ServiceUnavailableException('通用安全验证服务尚未配置。');
    try {
      const response = await this.get(
        '/api/v1/public/get-data?id=slide-default',
      );
      const data = challengeResponse.parse(response).data;
      return {
        captchaKey: data.captcha_key,
        image: data.master_image_base64,
        thumb: data.thumb_image_base64,
        width: data.master_width,
        height: data.master_height,
        thumbWidth: data.thumb_width,
        thumbHeight: data.thumb_height,
      };
    } catch {
      throw new ServiceUnavailableException(
        '通用安全验证暂时不可用，请稍后重试。',
      );
    }
  }

  async check(captchaKey: string, x: number, y: number): Promise<boolean> {
    const response = await this.post('/api/v1/public/check-data', {
      id: 'slide-default',
      captchaKey,
      value: `${x},${y}`,
    });
    return response.code === 200 && response.data === 'ok';
  }

  async isPassed(captchaKey: string): Promise<boolean> {
    const query = new URLSearchParams({captchaKey});
    const response = await this.get(
      `/api/v1/public/check-status?${query.toString()}`,
    );
    return response.code === 200 && response.data === 'ok';
  }

  private async get(path: string): Promise<{code?: number; data?: unknown}> {
    if (!config.CAPTCHA_ENABLED)
      throw new ServiceUnavailableException('通用安全验证服务尚未配置。');
    return this.request(new URL(path, config.CAPTCHA_SERVICE_URL));
  }

  private async post(
    path: string,
    body: Record<string, string>,
  ): Promise<{code?: number; data?: unknown}> {
    if (!config.CAPTCHA_ENABLED)
      throw new ServiceUnavailableException('通用安全验证服务尚未配置。');
    return this.request(new URL(path, config.CAPTCHA_SERVICE_URL), body);
  }

  private async request(
    url: URL,
    body?: Record<string, string>,
  ): Promise<{code?: number; data?: unknown}> {
    try {
      const response = await fetch(url, {
        method: body ? 'POST' : 'GET',
        ...(body
          ? {
              headers: {'Content-Type': 'application/json'},
              body: JSON.stringify(body),
            }
          : {}),
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error('Captcha provider returned an error.');
      }
      return z
        .object({code: z.number(), data: z.unknown()})
        .parse(await readJson(response));
    } catch {
      throw new ServiceUnavailableException(
        '通用安全验证暂时不可用，请稍后重试。',
      );
    }
  }
}
