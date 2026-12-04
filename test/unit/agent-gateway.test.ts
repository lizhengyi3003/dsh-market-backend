import {Readable} from 'node:stream';
import type {IncomingMessage, ServerResponse} from 'node:http';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {
  forwardModelRequest,
  ModelObserver,
  publicWebSource,
} from '../../src/agent-gateway.js';
import {agentOptionsSchema} from '../../src/agent-options.js';
import {config} from '../../src/config.js';

const originalKey = config.AGENT_API_KEY;
beforeEach(() => {
  config.AGENT_API_KEY = 'unit-test-only-gateway-key';
});
afterEach(() => {
  config.AGENT_API_KEY = originalKey;
  vi.unstubAllGlobals();
});

const output = {
  service_tier: 'default',
  output: [
    {
      id: 'search-1',
      type: 'web_search_call',
      action: {
        query: 'Vue official releases',
        sources: [
          {url: 'https://vuejs.org/about/releases'},
          {url: 'https://127.0.0.1/admin'},
        ],
      },
    },
    {
      type: 'message',
      content: [
        {
          type: 'output_text',
          annotations: [
            {
              type: 'url_citation',
              title: 'Vue 官方发布',
              url: 'https://vuejs.org/about/releases',
            },
          ],
        },
      ],
    },
  ],
};

describe('Per-answer model controls and native search', () => {
  it('collects split streamed citations, deduplicates URLs and preserves citation titles', () => {
    const observer = new ModelObserver();
    const bytes = new TextEncoder().encode(
      'data: ' +
        JSON.stringify({type: 'response.completed', response: output}) +
        '\r\n\r\ndata: [DONE]\n\n',
    );
    for (let i = 0; i < bytes.length; i += 5)
      observer.push(bytes.subarray(i, i + 5));
    const result = observer.result();
    expect(result.serviceTier).toBe('default');
    expect(result.searches).toHaveLength(1);
    expect(result.sources).toEqual([
      {title: 'Vue 官方发布', url: 'https://vuejs.org/about/releases'},
    ]);
  });

  it('rejects nonpublic, executable and credential-bearing source links', () => {
    for (const url of [
      'javascript:alert(1)',
      'file:///etc/passwd',
      'https://169.254.169.254/latest/meta-data/',
      'https://[::1]/',
      'https://localhost/',
      'https://service.internal/admin',
      'https://user:secret@example.com/',
    ])
      expect(publicWebSource({url})).toBeUndefined();
  });

  it.each([true, false])(
    'forwards fixed-provider requests with web search and Fast set to %s',
    async enabled => {
      const request = Readable.from([
        JSON.stringify({
          model: 'untrusted-model',
          tools: [
            {type: 'function', name: 'search_plugins'},
            {type: 'function', name: 'shell'},
            {type: 'web_search'},
          ],
        }),
      ]) as IncomingMessage;
      request.headers = {
        authorization: 'Bearer runtime-only-token',
        'content-type': 'application/json',
        'user-agent': 'Actual-DSH-runtime',
        cookie: 'private-cookie',
      };
      const response = {
        writeHead: vi.fn(),
        write: vi.fn().mockReturnValue(true),
        end: vi.fn(),
      } as unknown as ServerResponse;
      const fetch = vi
        .fn()
        .mockResolvedValue(
          new Response(
            'data: ' +
              JSON.stringify({type: 'response.completed', response: output}) +
              '\n\n',
            {headers: {'Content-Type': 'text/event-stream'}},
          ),
        );
      vi.stubGlobal('fetch', fetch);
      const result = await forwardModelRequest(
        request,
        response,
        agentOptionsSchema.parse({
          webSearch: enabled,
          fast: enabled,
          reasoningEffort: 'high',
        }),
        Date.now() + 10000,
      );
      const [url, init] = fetch.mock.calls[0]!;
      const body = JSON.parse(init.body);
      expect(url).toBe(`${config.AGENT_BASE_URL.replace(/\/$/, '')}/responses`);
      expect(body.model).toBe(config.AGENT_MODEL);
      expect(body.reasoning.effort).toBe('high');
      expect(body.service_tier).toBe(enabled ? 'priority' : 'default');
      expect(body.tools).toEqual([
        {type: 'function', name: 'search_plugins'},
        ...(enabled ? [{type: 'web_search'}] : []),
      ]);
      expect(init.redirect).toBe('error');
      expect(init.headers.get('authorization')).toBe(
        `Bearer ${config.AGENT_API_KEY}`,
      );
      expect(init.headers.get('cookie')).toBeNull();
      expect(init.headers.get('user-agent')).toBe('Actual-DSH-runtime');
      expect(response.end).toHaveBeenCalled();
      expect(result.serviceTier).toBe('default');
    },
  );
});
