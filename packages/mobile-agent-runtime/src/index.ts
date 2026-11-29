export { createOpenAICompatibleModel, type OpenAICompatibleModelOptions } from './openaiCompatible';

export type MobileAgentRole = 'user' | 'assistant' | 'tool';

export type MobileAgentContentBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_call'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; toolCallId: string; content: string; isError?: boolean };

export interface MobileAgentUserMessage {
  role: 'user';
  content: readonly Extract<MobileAgentContentBlock, { type: 'text' }>[];
}

export interface MobileAgentAssistantMessage {
  role: 'assistant';
  content: readonly Extract<MobileAgentContentBlock, { type: 'text' | 'tool_call' }>[];
}

export interface MobileAgentToolMessage {
  role: 'tool';
  content: readonly Extract<MobileAgentContentBlock, { type: 'tool_result' }>[];
}

export type MobileAgentMessage =
  | MobileAgentUserMessage
  | MobileAgentAssistantMessage
  | MobileAgentToolMessage;

export interface MobileAgentTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface MobileAgentModelRequest {
  messages: readonly MobileAgentMessage[];
  tools: readonly MobileAgentTool[];
  signal?: AbortSignal;
}

export interface MobileAgentModelResponse {
  message: Extract<MobileAgentMessage, { role: 'assistant' }>;
  stopReason: 'end_turn' | 'tool_use' | 'max_tokens';
}

export interface MobileAgentModel {
  complete(request: MobileAgentModelRequest): Promise<MobileAgentModelResponse>;
}

export interface MobileAgentToolExecutor {
  execute(name: string, input: unknown, context: { signal?: AbortSignal }): Promise<{
    content: string;
    isError?: boolean;
  }>;
}

export type MobileAgentEvent =
  | { type: 'assistant_message'; message: Extract<MobileAgentMessage, { role: 'assistant' }> }
  | { type: 'tool_started'; id: string; name: string; input: unknown }
  | { type: 'tool_finished'; id: string; name: string; content: string; isError: boolean }
  | { type: 'finished'; message: Extract<MobileAgentMessage, { role: 'assistant' }> }
  | { type: 'failed'; error: Error };

export interface RunMobileAgentOptions {
  model: MobileAgentModel;
  executor: MobileAgentToolExecutor;
  tools: readonly MobileAgentTool[];
  messages: readonly MobileAgentMessage[];
  maxTurns?: number;
  signal?: AbortSignal;
  onEvent?: (event: MobileAgentEvent) => void;
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function toolCalls(message: MobileAgentAssistantMessage) {
  return message.content.filter(
    (block): block is Extract<MobileAgentContentBlock, { type: 'tool_call' }> => block.type === 'tool_call',
  );
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  const error = new Error('Agent cancelled');
  error.name = 'AbortError';
  throw signal.reason ?? error;
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  return signal?.aborted === true || (error instanceof Error && error.name === 'AbortError');
}

async function executeToolCall(
  call: Extract<MobileAgentContentBlock, { type: 'tool_call' }>,
  executor: MobileAgentToolExecutor,
  toolNames: ReadonlySet<string>,
  signal: AbortSignal | undefined,
): Promise<Extract<MobileAgentContentBlock, { type: 'tool_result' }>> {
  if (!toolNames.has(call.name)) {
    return {
      type: 'tool_result',
      toolCallId: call.id,
      content: `Unknown tool: ${call.name}`,
      isError: true,
    };
  }

  try {
    const result = await executor.execute(call.name, call.input, { signal });
    return {
      type: 'tool_result',
      toolCallId: call.id,
      content: result.content,
      ...(result.isError ? { isError: true } : {}),
    };
  } catch (error) {
    if (isAbortError(error, signal)) {
      throw error;
    }
    return {
      type: 'tool_result',
      toolCallId: call.id,
      content: asError(error).message,
      isError: true,
    };
  }
}

/**
 * Runs the provider-neutral request -> tool execution -> request loop.
 * The model adapter owns wire-format conversion; the Android host owns side effects.
 */
export async function runMobileAgent(options: RunMobileAgentOptions): Promise<MobileAgentMessage[]> {
  const maxTurns = options.maxTurns ?? 16;
  if (!Number.isInteger(maxTurns) || maxTurns < 1) {
    throw new RangeError('maxTurns must be a positive integer');
  }

  const messages = [...options.messages];
  const toolNames = new Set(options.tools.map((tool) => tool.name));

  try {
    for (let turn = 0; turn < maxTurns; turn += 1) {
      throwIfAborted(options.signal);
      const response = await options.model.complete({
        messages: [...messages],
        tools: options.tools,
        signal: options.signal,
      });
      throwIfAborted(options.signal);
      const assistant = response.message;
      const calls = toolCalls(assistant);
      // A truncated tool call may contain incomplete arguments; never execute it.
      if (response.stopReason === 'max_tokens') {
        throw new Error('Model response reached its output limit; increase the output limit or shorten the task');
      }
      if ((response.stopReason === 'tool_use') !== (calls.length > 0)) {
        throw new Error('Model response stop reason does not match its tool calls');
      }
      const callIds = new Set(calls.map((call) => call.id));
      if (callIds.size !== calls.length || calls.some((call) => !call.id || !call.name)) {
        throw new Error('Model returned invalid or duplicate tool call IDs');
      }
      messages.push(assistant);
      options.onEvent?.({ type: 'assistant_message', message: assistant });

      if (calls.length === 0) {
        options.onEvent?.({ type: 'finished', message: assistant });
        return messages;
      }

      const results: Extract<MobileAgentContentBlock, { type: 'tool_result' }>[] = [];
      // Keep tool calls ordered: Android tools may request confirmation or mutate the same file.
      for (const call of calls) {
        throwIfAborted(options.signal);
        options.onEvent?.({ type: 'tool_started', id: call.id, name: call.name, input: call.input });
        throwIfAborted(options.signal);
        const result = await executeToolCall(call, options.executor, toolNames, options.signal);
        throwIfAborted(options.signal);
        options.onEvent?.({
          type: 'tool_finished',
          id: call.id,
          name: call.name,
          content: result.content,
          isError: result.isError === true,
        });
        results.push(result);
      }
      messages.push({ role: 'tool', content: results });
    }

    throw new Error(`Agent stopped after ${maxTurns} turns without a final response`);
  } catch (error) {
    const normalized = asError(error);
    options.onEvent?.({ type: 'failed', error: normalized });
    throw normalized;
  }
}
