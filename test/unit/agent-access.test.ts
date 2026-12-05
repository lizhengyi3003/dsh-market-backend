import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {AgentService} from '../../src/agent.js';
import type {Catalog} from '../../src/catalog.js';
import {config} from '../../src/config.js';
import type {Database} from '../../src/database.js';
import {runNativeAgent} from '../../src/dsh-runtime.js';
import type {Queue} from '../../src/queue.js';

vi.mock('../../src/dsh-runtime.js', () => ({runNativeAgent: vi.fn()}));

const originalKey = config.AGENT_API_KEY;
const originalTransport = config.AGENT_TRANSPORT;

beforeEach(() => {
  vi.clearAllMocks();
  config.AGENT_API_KEY = 'unit-test-only-model-key';
  config.AGENT_TRANSPORT = 'dsh';
});

afterEach(() => {
  config.AGENT_API_KEY = originalKey;
  config.AGENT_TRANSPORT = originalTransport;
  vi.unstubAllGlobals();
});

function fixture() {
  const run = {id: 'run-id', status: 'queued', prompt: '天空为什么是蓝色的？'};
  const db = {
    agentRun: {
      create: vi.fn().mockResolvedValue(run),
      findUnique: vi.fn().mockResolvedValue({
        ...run,
        userId: 'user-1',
        ipHash: 'private',
        calls: [],
      }),
      updateMany: vi.fn().mockResolvedValue({count: 1}),
      findUniqueOrThrow: vi.fn().mockResolvedValue(run),
      update: vi.fn().mockResolvedValue(run),
    },
    agentToolCall: {create: vi.fn()},
  };
  const queue = {send: vi.fn().mockResolvedValue(undefined)};
  const catalog = {list: vi.fn(), detail: vi.fn()};
  const agent = new AgentService(
    db as unknown as Database,
    queue as unknown as Queue,
    catalog as unknown as Catalog,
  );
  return {agent, db, queue, catalog};
}

describe('Agent public questions and read-only access', () => {
  it('accepts repeated questions, one-character input and text beyond the old limit without a quota query', async () => {
    const {agent, db, queue} = fixture();
    const prompts = ['好', '解释一下天空的颜色。'.repeat(200)];
    for (let i = 0; i < 7; i++) {
      await expect(
        agent.create(prompts[i % prompts.length]!, '192.0.2.10', 'user-1'),
      ).resolves.toMatchObject({status: 'queued'});
    }
    expect(db.agentRun.create).toHaveBeenCalledTimes(7);
    expect(queue.send).toHaveBeenCalledTimes(7);
    expect(db.agentRun.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({userId: 'user-1'}),
      }),
    );
    expect(
      db.agentRun.create.mock.calls[1]![0].data.prompt.length,
    ).toBeGreaterThan(1200);
  });

  it('accepts a general answer without requiring a catalog tool call', async () => {
    const {agent, db, catalog} = fixture();
    const answer = '空气分子对短波长蓝光的散射更强。';
    vi.mocked(runNativeAgent).mockResolvedValueOnce(answer);
    await agent.process('run-id');
    expect(db.agentRun.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {id: 'run-id'},
        data: expect.objectContaining({status: 'succeeded', answer}),
      }),
    );
    expect(db.agentToolCall.create).not.toHaveBeenCalled();
    expect(catalog.list).not.toHaveBeenCalled();
  });

  it('rejects unregistered operations before accessing data', async () => {
    const {agent, db, catalog} = fixture();
    for (const tool of [
      'read_file',
      'shell',
      'sync_plugins',
      'delete_plugins',
    ]) {
      await expect(agent.executeTool(tool, {}, new Set())).rejects.toThrow(
        '不支持的工具',
      );
    }
    expect(catalog.list).not.toHaveBeenCalled();
    expect(catalog.detail).not.toHaveBeenCalled();
    expect(db.agentRun.update).not.toHaveBeenCalled();
  });

  it('allows the Responses transport to answer ordinary questions without tools', async () => {
    config.AGENT_TRANSPORT = 'responses';
    const {agent, db} = fixture();
    const answer = '空气分子会更强地散射短波长的蓝光。';
    const request = vi.fn().mockResolvedValue(
      Response.json({
        output: [
          {type: 'message', content: [{type: 'output_text', text: answer}]},
        ],
      }),
    );
    vi.stubGlobal('fetch', request);
    await agent.process('run-id');
    const body = JSON.parse(request.mock.calls[0]![1].body);
    expect(body.tool_choice).toBe('auto');
    expect(body.tools.map((tool: {name: string}) => tool.name)).toEqual([
      'search_plugins',
      'get_plugin_details',
      'compare_plugins',
    ]);
    expect(db.agentRun.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {id: 'run-id'},
        data: expect.objectContaining({status: 'succeeded', answer}),
      }),
    );
    expect(db.agentToolCall.create).not.toHaveBeenCalled();
  });

  it('persists the selected controls and rejects unknown reasoning levels', async () => {
    const {agent, db} = fixture();
    await agent.create('查找 Vue 最新版本', '192.0.2.10', 'user-1', {
      webSearch: true,
      fast: true,
      reasoningEffort: 'high',
    });
    expect(db.agentRun.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        webSearch: true,
        fast: true,
        reasoningEffort: 'high',
      }),
    });
    await expect(
      agent.create('问题', '192.0.2.10', 'user-1', {
        reasoningEffort: 'arbitrary',
      }),
    ).rejects.toThrow();
  });

  it('scopes saved answers and tool records to the authenticated account', async () => {
    const {agent, db} = fixture();
    const runId = 'd9b88f76-cc11-4ab5-86a2-58b2fcc2ecbb';
    await expect(agent.get(runId, 'user-1')).resolves.toMatchObject({
      id: 'run-id',
      userId: 'user-1',
      calls: [],
    });
    expect(db.agentRun.findUnique).toHaveBeenCalledWith({
      where: {id: runId, userId: 'user-1'},
      include: {calls: {orderBy: {createdAt: 'asc'}}},
    });
    db.agentRun.findUnique.mockResolvedValueOnce(null);
    await expect(agent.get(runId, 'user-2')).rejects.toThrow(
      'Agent 任务不存在。',
    );
  });

  it('uses queued controls and persists native search evidence with the actual service tier', async () => {
    const {agent, db} = fixture();
    const options = {webSearch: true, fast: true, reasoningEffort: 'high'};
    db.agentRun.findUniqueOrThrow.mockResolvedValueOnce({
      id: 'run-id',
      status: 'queued',
      prompt: '查找 Vue 最新版本',
      ...options,
    });
    const sources = [{title: 'Vue', url: 'https://vuejs.org/'}];
    vi.mocked(runNativeAgent).mockImplementationOnce(
      async (_prompt, _execute, _deadline, selected, observe) => {
        expect(selected).toEqual(options);
        await observe?.({
          serviceTier: 'default',
          sources,
          searches: [{id: 'search-1', query: 'Vue latest version', sources}],
        });
        return 'Vue 官方发布信息。';
      },
    );
    await agent.process('run-id');
    expect(db.agentToolCall.create).toHaveBeenCalledWith({
      data: expect.objectContaining({tool: 'web_search', result: {sources}}),
    });
    expect(db.agentRun.update).toHaveBeenCalledWith({
      where: {id: 'run-id'},
      data: expect.objectContaining({
        status: 'succeeded',
        sources,
        serviceTier: 'default',
      }),
    });
  });
});
