import { describe, expect, it, vi } from 'vitest';
import {
  createOpenAICompatibleModel,
  runMobileAgent,
  type MobileAgentAssistantMessage,
  type MobileAgentModel,
  type MobileAgentTool,
  type MobileAgentToolExecutor,
} from './index';

/*
 * 测试价值
 * - 生产入口与可观察结果：runMobileAgent；模型收到本地工具结果、最终答复或失败状态。
 * - Bug／规则依据：新增独立 mobile runtime 的工具调用契约；此前没有运行时覆盖。
 * - 现有覆盖缺口：仓库现有桌面 Agent 测试不覆盖此 package 的宿主注入 API。
 * - 最小失败输入：assistant tool_call、未知工具、executor rejection、持续工具调用。
 * - tier：unit；使用内存 fake，无真实网络、文件或等待。
 * - 实测耗时：Vitest 3.2.4 单文件测试 37ms，进程总耗时 1.43s（2026-11-27）。
 */

const tools: readonly MobileAgentTool[] = [{
  name: 'read_workspace_file',
  description: 'Read a text file from the app workspace.',
  inputSchema: {
    type: 'object',
    properties: { path: { type: 'string' } },
    required: ['path'],
    additionalProperties: false,
  },
}];

function assistant(...content: MobileAgentAssistantMessage['content'][number][]): MobileAgentAssistantMessage {
  return { role: 'assistant', content };
}

function sequence(...responses: MobileAgentAssistantMessage[]): MobileAgentModel {
  let index = 0;
  return {
    complete: vi.fn(async () => ({
      message: responses[Math.min(index++, responses.length - 1)]!,
      stopReason: index >= responses.length ? 'end_turn' as const : 'tool_use' as const,
    })),
  };
}

function executor(result: string): MobileAgentToolExecutor {
  return { execute: vi.fn(async () => ({ content: result })) };
}

describe('runMobileAgent', () => {
  it('returns a final response after executing a local tool and appending its result', async () => {
    const model = sequence(
      assistant({ type: 'tool_call', id: 'call-1', name: 'read_workspace_file', input: { path: 'todo.md' } }),
      assistant({ type: 'text', text: 'The file says: ship it.' }),
    );
    const localExecutor = executor('ship it.');
    const events: string[] = [];

    const messages = await runMobileAgent({
      model,
      executor: localExecutor,
      tools,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Read todo.md' }] }],
      onEvent: (event) => events.push(event.type),
    });

    expect(localExecutor.execute).toHaveBeenCalledWith(
      'read_workspace_file',
      { path: 'todo.md' },
      { signal: undefined },
    );
    expect(messages.at(-1)).toEqual({
      role: 'assistant',
      content: [{ type: 'text', text: 'The file says: ship it.' }],
    });
    expect(events).toEqual([
      'assistant_message', 'tool_started', 'tool_finished', 'assistant_message', 'finished',
    ]);
    expect(model.complete).toHaveBeenLastCalledWith(expect.objectContaining({
      messages: expect.arrayContaining([{
        role: 'tool',
        content: [{ type: 'tool_result', toolCallId: 'call-1', content: 'ship it.' }],
      }]),
    }));
  });

  it.each([null, ''])('serializes tool round trips with text content %j to OpenAI Chat Completions wire format', async (content) => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body)) as {
        messages: Array<Record<string, unknown>>;
        tools: Array<Record<string, unknown>>;
      };
      if (request.messages.some((message) => message.role === 'tool')) {
        return new Response(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'Done.' }, finish_reason: 'stop' }],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        choices: [{
          message: {
            role: 'assistant',
            content,
            tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'read_workspace_file', arguments: '{"path":"todo.md"}' } }],
          },
          finish_reason: 'tool_calls',
        }],
      }), { status: 200 });
    });
    const model = createOpenAICompatibleModel({
      baseUrl: 'https://api.example.test/v1/',
      model: 'example-model',
      apiKey: 'test-secret',
      fetch: fetchMock,
    });
    const request: import('./index').MobileAgentModelRequest = {
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Read todo.md' }] }],
      tools,
    };
    const toolResponse = await model.complete(request);
    expect(toolResponse).toEqual({
      message: assistant({ type: 'tool_call', id: 'call-1', name: 'read_workspace_file', input: { path: 'todo.md' } }),
      stopReason: 'tool_use',
    });

    const finalResponse = await model.complete({
      messages: [...request.messages, toolResponse.message, {
        role: 'tool',
        content: [{ type: 'tool_result', toolCallId: 'call-1', content: 'ship it.' }],
      }],
      tools,
    });
    expect(finalResponse.message.content).toEqual([{ type: 'text', text: 'Done.' }]);
    expect(fetchMock).toHaveBeenLastCalledWith('https://api.example.test/v1/chat/completions', expect.objectContaining({
      headers: expect.objectContaining({ authorization: 'Bearer test-secret' }),
      body: expect.stringContaining('"tool_call_id":"call-1"'),
    }));
  });

  it('does not execute adapter tool calls when the provider marks the response truncated', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      choices: [{
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [{
            id: 'partial',
            type: 'function',
            function: { name: 'read_workspace_file', arguments: '{"path":"todo.md"}' },
          }],
        },
        finish_reason: 'length',
      }],
    }), { status: 200 }));
    const model = createOpenAICompatibleModel({
      baseUrl: 'https://api.example.test/v1',
      model: 'example-model',
      apiKey: 'test-secret',
      fetch: fetchMock,
    });
    const localExecutor = executor('must not run');

    await expect(runMobileAgent({
      model,
      executor: localExecutor,
      tools,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Read todo.md' }] }],
    })).rejects.toThrow('reached its output limit');
    expect(localExecutor.execute).toHaveBeenCalledTimes(0);
  });

  it('returns an unknown-tool error to the model without executing it', async () => {
    const model = sequence(
      assistant({ type: 'tool_call', id: 'call-1', name: 'delete_everything', input: {} }),
      assistant({ type: 'text', text: 'I cannot run that tool.' }),
    );
    const localExecutor = executor('should not run');

    await runMobileAgent({ model, executor: localExecutor, tools, messages: [] });

    expect(localExecutor.execute).toHaveBeenCalledTimes(0);
    expect(model.complete).toHaveBeenLastCalledWith(expect.objectContaining({
      messages: expect.arrayContaining([{
        role: 'tool',
        content: [{
          type: 'tool_result',
          toolCallId: 'call-1',
          content: 'Unknown tool: delete_everything',
          isError: true,
        }],
      }]),
    }));
  });

  it('returns ordinary executor errors to the model, then accepts its recovery response', async () => {
    const model = sequence(
      assistant({ type: 'tool_call', id: 'call-1', name: 'read_workspace_file', input: {} }),
      assistant({ type: 'text', text: 'The file could not be read because permission was denied.' }),
    );
    const localExecutor: MobileAgentToolExecutor = {
      execute: vi.fn(async () => { throw new Error('permission denied'); }),
    };
    const events: string[] = [];

    const messages = await runMobileAgent({
      model,
      executor: localExecutor,
      tools,
      messages: [],
      onEvent: (event) => events.push(event.type),
    });

    expect(messages).toContainEqual({
      role: 'tool',
      content: [{ type: 'tool_result', toolCallId: 'call-1', content: 'permission denied', isError: true }],
    });
    expect(messages.at(-1)).toEqual({ role: 'assistant', content: [{
      type: 'text', text: 'The file could not be read because permission was denied.',
    }] });
    expect(events).toEqual([
      'assistant_message', 'tool_started', 'tool_finished', 'assistant_message', 'finished',
    ]);
  });

  it('stops when cancelled before the first model request', async () => {
    const controller = new AbortController();
    controller.abort();
    const model: MobileAgentModel = { complete: vi.fn() };

    await expect(runMobileAgent({
      model,
      executor: executor('unused'),
      tools,
      messages: [],
      signal: controller.signal,
    })).rejects.toMatchObject({ name: 'AbortError' });
    expect(model.complete).toHaveBeenCalledTimes(0);
  });

  it('keeps tool calls ordered and does not start later tools after cancellation', async () => {
    const controller = new AbortController();
    const model: MobileAgentModel = {
      complete: vi.fn(async () => ({
        message: assistant(
          { type: 'tool_call', id: 'first', name: 'read_workspace_file', input: { path: 'a.md' } },
          { type: 'tool_call', id: 'second', name: 'read_workspace_file', input: { path: 'b.md' } },
        ),
        stopReason: 'tool_use' as const,
      })),
    };
    const order: string[] = [];
    const localExecutor: MobileAgentToolExecutor = {
      execute: vi.fn(async (_name, input: unknown) => {
        const path = (input as { path: string }).path;
        order.push(path);
        controller.abort();
        return { content: path };
      }),
    };

    await expect(runMobileAgent({
      model,
      executor: localExecutor,
      tools,
      messages: [],
      signal: controller.signal,
    })).rejects.toMatchObject({ name: 'AbortError' });
    expect(order).toEqual(['a.md']);
    expect(localExecutor.execute).toHaveBeenCalledTimes(1);
  });

  it('does not execute partial tool calls when the model response was truncated', async () => {
    const model: MobileAgentModel = {
      complete: vi.fn(async () => ({
        message: assistant({ type: 'tool_call', id: 'partial', name: 'read_workspace_file', input: {} }),
        stopReason: 'max_tokens' as const,
      })),
    };
    const localExecutor = executor('unused');

    await expect(runMobileAgent({ model, executor: localExecutor, tools, messages: [] }))
      .rejects.toThrow('reached its output limit');
    expect(localExecutor.execute).toHaveBeenCalledTimes(0);
  });

  it('enforces a turn limit instead of looping forever', async () => {
    const model: MobileAgentModel = {
      complete: vi.fn(async () => ({
        message: assistant({ type: 'tool_call', id: 'repeat', name: 'read_workspace_file', input: {} }),
        stopReason: 'tool_use' as const,
      })),
    };

    await expect(runMobileAgent({
      model,
      executor: executor('ok'),
      tools,
      messages: [],
      maxTurns: 2,
    })).rejects.toThrow('stopped after 2 turns');
    expect(model.complete).toHaveBeenCalledTimes(2);
  });
});
