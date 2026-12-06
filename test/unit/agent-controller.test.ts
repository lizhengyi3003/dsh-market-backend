import {UnauthorizedException} from '@nestjs/common';
import type {FastifyRequest} from 'fastify';
import {describe, expect, it, vi} from 'vitest';
import {AgentController} from '../../src/controllers/agent.js';
import type {AgentService} from '../../src/agent.js';
import type {Auth} from '../../src/auth.js';
import type {IdentityService} from '../../src/identity.js';

function fixture() {
  const agent = {create: vi.fn(), get: vi.fn()};
  const auth = {checkOrigin: vi.fn()};
  const identity = {requireUser: vi.fn()};
  return {
    controller: new AgentController(
      agent as unknown as AgentService,
      auth as unknown as Auth,
      identity as unknown as IdentityService,
    ),
    agent,
    auth,
    identity,
    request: {ip: '192.0.2.1', headers: {}} as FastifyRequest,
  };
}

describe('Agent account boundary', () => {
  it('rejects a guest before queuing an answer', async () => {
    const {controller, agent, identity, request} = fixture();
    identity.requireUser.mockRejectedValue(
      new UnauthorizedException('请先登录账户后使用 AI 助手。'),
    );
    await expect(controller.create({prompt: '你好'}, request)).rejects.toThrow(
      '请先登录账户后使用 AI 助手。',
    );
    expect(agent.create).not.toHaveBeenCalled();
  });

  it('passes the verified user ID to task creation and retrieval', async () => {
    const {controller, agent, auth, identity, request} = fixture();
    identity.requireUser.mockResolvedValue({id: 'user-123'});
    await controller.create({prompt: '查找计算器'}, request);
    expect(auth.checkOrigin).toHaveBeenCalledWith(request);
    expect(agent.create).toHaveBeenCalledWith(
      '查找计算器',
      request.ip,
      'user-123',
      {
        webSearch: false,
        reasoningEffort: 'low',
        fast: false,
      },
    );

    await controller.get('d9b88f76-cc11-4ab5-86a2-58b2fcc2ecbb', request);
    expect(agent.get).toHaveBeenCalledWith(
      'd9b88f76-cc11-4ab5-86a2-58b2fcc2ecbb',
      'user-123',
    );
  });
});
