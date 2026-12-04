import {randomBytes} from 'node:crypto';
import {createServer} from 'node:http';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {join, resolve} from 'node:path';
import {DeepSeekHarness} from '@deepseek-ai/dsh-sdk-client';
import {config, dataDir} from './config.js';

/** Runs the actual supported DSH client with only the three catalog tools. */
export async function runNativeAgent(
  prompt: string,
  execute: (name: string, args: unknown) => Promise<unknown>,
): Promise<string> {
  const token = randomBytes(32).toString('hex');
  let toolCount = 0;
  const server = createServer(async (request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (
      request.method !== 'POST' ||
      request.url !== '/tool' ||
      request.headers.authorization !== `Bearer ${token}`
    ) {
      response.writeHead(403).end('{}');
      return;
    }
    try {
      if (++toolCount > 20) throw new Error('本次工具调用达到上限。');
      let body = '';
      for await (const chunk of request) {
        body += String(chunk);
        if (Buffer.byteLength(body) > 16384) throw new Error('工具参数过长。');
      }
      const input = JSON.parse(body) as {name: string; arguments: unknown};
      if (
        !['search_plugins', 'get_plugin_details', 'compare_plugins'].includes(
          input.name,
        )
      )
        throw new Error('不支持的工具。');
      const value = await execute(input.name, input.arguments);
      response.end(JSON.stringify({data: value}));
    } catch {
      response
        .writeHead(400)
        .end(JSON.stringify({error: '工具请求失败，请检查参数。'}));
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as {port: number};
  const home = join(dataDir, 'agent-runtime');
  const workspace = join(dataDir, 'agent-workspace');
  await mkdir(home, {recursive: true});
  await mkdir(workspace, {recursive: true});
  const patchPath = join(home, 'market.patch.yml');
  const patchTemplate = await readFile(
    resolve('runtime/agent.patch.yml'),
    'utf8',
  );
  await writeFile(
    patchPath,
    patchTemplate.replace(
      '!!js process.env.MARKET_TOOLS_MODULE',
      JSON.stringify(pathToFileURL(resolve('runtime/dsh-tools.mjs')).href),
    ),
  );
  const childEnv: Record<string, string> = {};
  for (const key of [
    'PATH',
    'SystemRoot',
    'WINDIR',
    'TEMP',
    'TMP',
    'HOME',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
  ])
    if (process.env[key]) childEnv[key] = process.env[key]!;
  Object.assign(childEnv, {
    DSH_PRIMARY_RUNTIME: '',
    AGENT_API_KEY: config.AGENT_API_KEY,
    AGENT_BASE_URL: config.AGENT_BASE_URL,
    AGENT_MODEL: config.AGENT_MODEL,
    MARKET_TOOL_URL: `http://127.0.0.1:${address.port}/tool`,
    MARKET_TOOL_TOKEN: token,
    MARKET_TOOLS_MODULE: resolve('runtime/dsh-tools.mjs'),
  });
  const harness = new DeepSeekHarness({
    profile: 'sdk-minimal',
    dshHome: home,
    cwd: workspace,
    patches: [patchPath],
    provider: 'market-provider',
    model: config.AGENT_MODEL,
    maxTokens: 5000,
    env: childEnv,
    initializeTimeoutMs: 30000,
    requestTimeoutMs: 180000,
  });
  try {
    const result = await Promise.race([
      harness.run(prompt),
      new Promise<never>((_resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('DSH Agent 超过 180 秒执行上限。')),
          180000,
        );
        timer.unref();
      }),
    ]);
    if (process.env.DSH_MARKET_DEBUG === '1')
      console.log(
        JSON.stringify({
          finishReason: result.finishReason,
          finalResponse: result.finalResponse,
          eventTypes: [...new Set(result.events.map(e => e.type))],
        }),
      );
    if (result.finishReason !== 'completed' || !result.finalResponse.trim())
      throw new Error(`DSH Agent 未正常完成：${result.finishReason}`);
    return result.finalResponse;
  } finally {
    await harness.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}
