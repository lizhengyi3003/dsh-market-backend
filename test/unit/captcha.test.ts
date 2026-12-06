import {afterEach, describe, expect, it, vi} from 'vitest';
import {BehaviorCaptchaService} from '../../src/captcha.js';
import {config} from '../../src/config.js';

const original = {
  enabled: config.CAPTCHA_ENABLED,
  url: config.CAPTCHA_SERVICE_URL,
};
const image = 'data:image/png;base64,aGVsbG8=';

afterEach(() => {
  config.CAPTCHA_ENABLED = original.enabled;
  config.CAPTCHA_SERVICE_URL = original.url;
  vi.unstubAllGlobals();
});

describe('generic Go captcha adapter', () => {
  it('returns only display-safe challenge data and keeps solution coordinates private', async () => {
    config.CAPTCHA_ENABLED = true;
    config.CAPTCHA_SERVICE_URL = 'http://dsh-common-captcha:8080';
    const fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          code: 200,
          message: 'success',
          data: {
            captcha_key: 'test-captcha-key-123456',
            master_image_base64: image,
            thumb_image_base64: image,
            master_width: '300',
            master_height: '220',
            thumb_width: '60',
            thumb_height: '60',
            display_x: 123,
            display_y: 45,
          },
        }),
      ),
    );
    vi.stubGlobal('fetch', fetch);

    await expect(new BehaviorCaptchaService().getChallenge()).resolves.toEqual({
      captchaKey: 'test-captcha-key-123456',
      image,
      thumb: image,
      width: 300,
      height: 220,
      thumbWidth: 60,
      thumbHeight: 60,
    });
    expect(String(fetch.mock.calls[0]![0])).toBe(
      'http://dsh-common-captcha:8080/api/v1/public/get-data?id=slide-default',
    );
    expect(fetch.mock.calls[0]![1]).toEqual(
      expect.objectContaining({redirect: 'error'}),
    );
  });

  it('submits only the user-selected point and checks the provider status', async () => {
    config.CAPTCHA_ENABLED = true;
    config.CAPTCHA_SERVICE_URL = 'http://dsh-common-captcha:8080';
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({code: 200, data: 'ok'})),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({code: 200, data: 'ok'})),
      );
    vi.stubGlobal('fetch', fetch);
    const service = new BehaviorCaptchaService();

    await expect(
      service.check('test-captcha-key-123456', 88, 47),
    ).resolves.toBe(true);
    await expect(service.isPassed('test-captcha-key-123456')).resolves.toBe(
      true,
    );
    expect(JSON.parse(fetch.mock.calls[0]![1]!.body as string)).toEqual({
      id: 'slide-default',
      captchaKey: 'test-captcha-key-123456',
      value: '88,47',
    });
    expect(String(fetch.mock.calls[1]![0])).toContain(
      'check-status?captchaKey=',
    );
  });

  it('fails closed when the generic captcha service is disabled or unavailable', async () => {
    config.CAPTCHA_ENABLED = false;
    await expect(new BehaviorCaptchaService().getChallenge()).rejects.toThrow(
      '通用安全验证服务尚未配置',
    );

    config.CAPTCHA_ENABLED = true;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValue(new Error('private host')),
    );
    await expect(new BehaviorCaptchaService().getChallenge()).rejects.toThrow(
      '通用安全验证暂时不可用',
    );
  });

  it('does not accept failed slider or status responses as a passed challenge', async () => {
    config.CAPTCHA_ENABLED = true;
    config.CAPTCHA_SERVICE_URL = 'http://dsh-common-captcha:8080';
    const fetch = vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(
          new Response(JSON.stringify({code: 200, data: 'failed'})),
        ),
      );
    vi.stubGlobal('fetch', fetch);
    const service = new BehaviorCaptchaService();
    await expect(
      service.check('test-captcha-key-123456', 80, 40),
    ).resolves.toBe(false);
    await expect(service.isPassed('test-captcha-key-123456')).resolves.toBe(
      false,
    );
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('rejects oversized provider responses and cancels the response stream', async () => {
    config.CAPTCHA_ENABLED = true;
    config.CAPTCHA_SERVICE_URL = 'http://dsh-common-captcha:8080';
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(4_100_001));
      },
      cancel() {
        cancelled = true;
      },
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body)));

    await expect(new BehaviorCaptchaService().getChallenge()).rejects.toThrow(
      '通用安全验证暂时不可用',
    );
    expect(cancelled).toBe(true);
  });
});
