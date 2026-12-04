import {randomBytes} from 'node:crypto';
import {createServer} from 'node:http';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {join, resolve} from 'node:path';
import {DeepSeekHarness} from '@deepseek-ai/dsh-sdk-client';
import {config, dataDir} from './config.js';
import {isProviderTurnLimit, ProviderTurnLimitError} from './agent-session.js';

const maxModelTurns = 12;

/** Runs the actual supported DSH client with only the three catalog tools. */
export async function runNativeAgent(
  prompt: string,
  execute: (name: string, args: unknown) => Promise<unknown>,
  deadline: number,
): Promise<string> {
  const token = randomBytes(32).toString('hex');
  await mkdir(dataDir, {recursive: true});
  const directory = await mkdtemp(join(dataDir, 'agent-run-'));
  let harness: DeepSeekHarness | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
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
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address() as {port: number};
    const home = join(directory, 'home');
    const workspace = join(directory, 'workspace');
    await Promise.all([mkdir(home), mkdir(workspace)]);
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
    const childEnv: Record<string, string> = {
      HOME: home,
      USERPROFILE: home,
      TMPDIR: directory,
      TEMP: directory,
      TMP: directory,
      DSH_PRIMARY_RUNTIME: '',
      AGENT_API_KEY: config.AGENT_API_KEY,
      AGENT_BASE_URL: config.AGENT_BASE_URL,
      AGENT_MODEL: config.AGENT_MODEL,
      MARKET_TOOL_URL: `http://127.0.0.1:${address.port}/tool`,
      MARKET_TOOL_TOKEN: token,
    };
    for (const key of ['PATH', 'SystemRoot', 'WINDIR']) {
      if (process.env[key]) childEnv[key] = process.env[key]!;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('DSH Agent 超过执行时间上限。');
    harness = new DeepSeekHarness({
      profile: 'sdk-minimal',
      dshHome: home,
      cwd: workspace,
      processCwd: workspace,
      patches: [patchPath],
      provider: 'market-provider',
      model: config.AGENT_MODEL,
      maxTokens: 5000,
      env: childEnv,
      initializeTimeoutMs: Math.min(30000, remaining),
      requestTimeoutMs: remaining,
    });
    let modelTurns = 0;
    const result = await Promise.race([
      // The SDK routes a leading slash to native commands. Send ordinary text
      // with a fixed prefix and encode the caller's text as a single value.
      harness.run(`用户的目录查询：${JSON.stringify(prompt)}`, {
        onNotification(notification) {
          const event = notification.params.event as
            {type?: string} | undefined;
          if (
            notification.method === 'session.event' &&
            event?.type === 'assistant/message' &&
            ++modelTurns >= maxModelTurns
          ) {
            throw new Error('本次目录查询达到模型轮次上限，请缩小查询范围。');
          }
        },
      }),
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(
          () => reject(new Error('DSH Agent 超过执行时间上限。')),
          remaining,
        );
        timeout.unref();
      }),
    ]);
    if (result.finishReason !== 'completed') {
      for (const event of result.events) {
        if (
          event.type === 'turn/end' &&
          event.data.reason.kind === 'error' &&
          isProviderTurnLimit(event.data.reason.error.message)
        ) {
          throw new ProviderTurnLimitError();
        }
      }
      throw new Error('模型未完成查询，请稍后重试。');
    }
    if (!result.finalResponse.trim() || result.finalResponse.includes(token))
      throw new Error('模型未返回可展示的目录结果。');
    return result.finalResponse;
  } finally {
    clearTimeout(timeout);
    server.closeAllConnections();
    await Promise.all([
      harness?.close(),
      new Promise<void>(resolve => server.close(() => resolve())),
    ]).finally(() => rm(directory, {recursive: true, force: true}));
  }
}
