import {access} from 'node:fs/promises';
import {describe, expect, it, vi} from 'vitest';
import {
  ProviderTurnLimitError,
  responseReachedTurnLimit,
  retryWithFreshSession,
} from '../../src/agent-session.js';
import {runNativeAgent} from '../../src/dsh-runtime.js';

const harness = vi.hoisted(() => ({
  run: vi.fn(),
  close: vi.fn(),
  env: {} as Record<string, string>,
  home: '',
}));

vi.mock('@deepseek-ai/dsh-sdk-client', () => ({
  DeepSeekHarness: class {
    run = harness.run;
    close = harness.close;
    constructor(options: {env: Record<string, string>; dshHome: string}) {
      harness.env = options.env;
      harness.home = options.dshHome;
    }
  },
}));

describe('Agent session isolation', () => {
  it('recognizes the upstream 100-turn response and only that HTTP failure', async () => {
    const encode = new TextEncoder();
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(encode.encode('{"message":"当前会话模型已回复 '));
        controller.enqueue(encode.encode('100 轮，达到上限。"}'));
        controller.close();
      },
    });
    expect(
      await responseReachedTurnLimit(new Response(body, {status: 400})),
    ).toBe(true);
    expect(
      await responseReachedTurnLimit(
        new Response('invalid model', {status: 400}),
      ),
    ).toBe(false);
  });

  it('resets once and shares the original deadline', async () => {
    const cap = new ProviderTurnLimitError();
    const run = vi.fn().mockRejectedValue(cap);
    const reset = vi.fn();
    await expect(
      retryWithFreshSession(run, reset, Date.now() + 60000),
    ).rejects.toBe(cap);
    expect(run).toHaveBeenCalledTimes(2);
    expect(reset).toHaveBeenCalledTimes(1);
    reset.mockClear();
    run.mockClear();
    await expect(
      retryWithFreshSession(run, reset, Date.now() + 1000),
    ).rejects.toBe(cap);
    expect(run).toHaveBeenCalledTimes(1);
    expect(reset).not.toHaveBeenCalled();
  });

  it('routes command-like input as text and limits authenticated bridge calls to catalog tools', async () => {
    harness.run.mockImplementationOnce(async (input: string) => {
      expect(input).toBe('用户的目录查询："/compact"');
      expect(harness.env).not.toHaveProperty('DATABASE_URL');
      const call = (name: string, token: string) =>
        fetch(harness.env.MARKET_TOOL_URL!, {
          method: 'POST',
          headers: {Authorization: `Bearer ${token}`},
          body: JSON.stringify({name, arguments: {keyword: 'calculator'}}),
        });
      expect((await call('search_plugins', 'unrecognized')).status).toBe(403);
      expect(
        (await call('unregistered_tool', harness.env.MARKET_TOOL_TOKEN!))
          .status,
      ).toBe(400);
      expect(
        (await call('search_plugins', harness.env.MARKET_TOOL_TOKEN!)).status,
      ).toBe(200);
      return {finishReason: 'completed', finalResponse: '目录结果'};
    });
    const execute = vi.fn().mockResolvedValue({items: []});
    await expect(
      runNativeAgent('/compact', execute, Date.now() + 10000),
    ).resolves.toBe('目录结果');
    expect(execute).toHaveBeenCalledExactlyOnceWith('search_plugins', {
      keyword: 'calculator',
    });
    await expect(access(harness.home)).rejects.toMatchObject({code: 'ENOENT'});
  });

  it('maps the actual SDK failure event to the provider limit error', async () => {
    harness.run.mockResolvedValueOnce({
      finishReason: 'error',
      events: [
        {
          type: 'turn/end',
          data: {
            reason: {
              kind: 'error',
              error: {
                message: 'This conversation has reached 100 model turns.',
              },
            },
          },
        },
      ],
    });
    await expect(
      runNativeAgent('calculator', vi.fn(), Date.now() + 10000),
    ).rejects.toBeInstanceOf(ProviderTurnLimitError);
  });
});
