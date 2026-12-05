import type {IncomingMessage, ServerResponse} from 'node:http';
import {isIP} from 'node:net';
import {config} from './config.js';
import {
  modelRequestOptions,
  type AgentOptions,
  type ModelObservation,
  type NativeSearch,
  type WebSource,
} from './agent-options.js';

type JsonObject = Record<string, unknown>;
const object = (value: unknown): JsonObject =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonObject)
    : {};

/** Web sources are links only; the server never fetches model-supplied URLs. */
export function publicWebSource(value: unknown): WebSource | undefined {
  const source = object(value);
  if (typeof source.url !== 'string' || source.url.length > 2048) return;
  try {
    const url = new URL(source.url);
    const host = url.hostname.toLowerCase();
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.port ||
      isIP(host.replace(/^\[|\]$/g, '')) ||
      !host.includes('.') ||
      /(^|\.)(localhost|local|internal|test|invalid)$/.test(host) ||
      host === 'metadata.google.internal' ||
      host === 'instance-data.ec2.internal'
    )
      return;
    return {
      url: url.href,
      title:
        typeof source.title === 'string'
          ? source.title.slice(0, 200)
          : url.hostname,
    };
  } catch {
    return;
  }
}

/** Collect hosted search calls and citations across both streamed and JSON responses. */
export class ModelObserver {
  private readonly searches = new Map<string, NativeSearch>();
  private readonly citations = new Map<string, WebSource>();
  private readonly searchSources = new Map<string, WebSource>();
  private serviceTier: string | null = null;
  private buffer = '';
  private readonly decoder = new TextDecoder();

  private source(value: unknown, target: Map<string, WebSource>) {
    const source = publicWebSource(value);
    if (source && target.size < 40) target.set(source.url, source);
    return source;
  }

  private item(value: unknown) {
    const item = object(value);
    if (item.type === 'web_search_call' && typeof item.id === 'string') {
      const action = object(item.action);
      const sources = Array.isArray(action.sources)
        ? action.sources.flatMap(value => {
            const source = this.source(value, this.searchSources);
            return source ? [source] : [];
          })
        : [];
      if (this.searches.size < 20 || this.searches.has(item.id))
        this.searches.set(item.id, {
          id: item.id,
          query:
            typeof action.query === 'string' ? action.query.slice(0, 500) : '',
          sources: sources.slice(0, 20),
        });
    }
    if (Array.isArray(item.content))
      for (const content of item.content) {
        const annotations = object(content).annotations;
        if (Array.isArray(annotations))
          annotations.forEach(value => this.source(value, this.citations));
      }
  }

  response(value: unknown) {
    const response = object(value);
    if (typeof response.service_tier === 'string')
      this.serviceTier = response.service_tier;
    if (Array.isArray(response.output))
      response.output.forEach(x => this.item(x));
  }

  private event(value: unknown) {
    const event = object(value);
    if (event.type === 'response.output_item.done') this.item(event.item);
    if (event.type === 'response.output_text.annotation.added')
      this.source(event.annotation, this.citations);
    if (event.type === 'response.completed') this.response(event.response);
  }

  push(chunk: Uint8Array) {
    this.buffer += this.decoder.decode(chunk, {stream: true});
    if (this.buffer.length > 2 * 1024 * 1024)
      throw new Error('模型事件超过大小限制。');
    let boundary: number;
    while ((boundary = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, boundary).replace(/\r$/, '');
      this.buffer = this.buffer.slice(boundary + 1);
      if (!line.startsWith('data: ')) continue;
      try {
        this.event(JSON.parse(line.slice(6)));
      } catch {
        // SSE terminal markers and non-JSON keepalive lines carry no citations.
      }
    }
  }

  result(): ModelObservation {
    const sources = this.citations.size ? this.citations : this.searchSources;
    return {
      serviceTier: this.serviceTier,
      searches: [...this.searches.values()].slice(0, 20),
      sources: [...sources.values()].slice(0, 8),
    };
  }
}

/** Forward only the authenticated runtime's Responses endpoint to its fixed provider. */
export async function forwardModelRequest(
  request: IncomingMessage,
  response: ServerResponse,
  options: AgentOptions,
  deadline: number,
): Promise<ModelObservation> {
  const chunks: Buffer[] = [];
  let receivedBytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.from(chunk);
    receivedBytes += buffer.length;
    if (receivedBytes > 2 * 1024 * 1024)
      throw new Error('模型请求超过大小限制。');
    chunks.push(buffer);
  }
  const payload = object(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  Object.assign(payload, modelRequestOptions(options));
  payload.model = config.AGENT_MODEL;
  const functions = Array.isArray(payload.tools)
    ? payload.tools.filter(
        tool =>
          object(tool).type === 'function' &&
          ['search_plugins', 'get_plugin_details', 'compare_plugins'].includes(
            String(object(tool).name),
          ),
      )
    : [];
  payload.tools = [
    ...functions,
    ...(options.webSearch ? [{type: 'web_search'}] : []),
  ];
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers))
    if (
      typeof value === 'string' &&
      ![
        'host',
        'connection',
        'content-length',
        'authorization',
        'cookie',
        'proxy-authorization',
        'transfer-encoding',
      ].includes(name)
    )
      headers.set(name, value);
  headers.set('Authorization', `Bearer ${config.AGENT_API_KEY}`);
  const upstream = await fetch(
    `${config.AGENT_BASE_URL.replace(/\/$/, '')}/responses`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      redirect: 'error',
      signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
    },
  );
  response.writeHead(upstream.status, {
    'Content-Type': upstream.headers.get('Content-Type') || 'text/event-stream',
  });
  const observer = new ModelObserver();
  if (upstream.body)
    for await (const chunk of upstream.body) {
      observer.push(chunk);
      if (!response.write(chunk))
        await new Promise<void>((resolve, reject) => {
          const drained = () => {
            response.off('close', closed);
            resolve();
          };
          const closed = () => {
            response.off('drain', drained);
            reject(new Error('模型连接已关闭。'));
          };
          response.once('drain', drained);
          response.once('close', closed);
        });
    }
  response.end();
  return observer.result();
}
