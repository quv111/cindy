import type {
  MobileAgentAssistantMessage,
  MobileAgentContentBlock,
  MobileAgentMessage,
  MobileAgentModel,
  MobileAgentModelRequest,
  MobileAgentModelResponse,
  MobileAgentTool,
} from './index';

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface OpenAICompatibleModelOptions {
  /** API root, e.g. https://api.example.com/v1. */
  baseUrl: string;
  model: string;
  apiKey: string;
  timeoutMs?: number;
  fetch?: FetchLike;
}

type OpenAIChatMessage = Record<string, unknown>;

function normalizeBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(trimmed)) {
    throw new TypeError('baseUrl must be an HTTP or HTTPS URL');
  }
  return trimmed.replace(/\/chat\/completions$/i, '');
}

function textContent(message: MobileAgentMessage): string {
  return message.content
    .filter((block): block is Extract<MobileAgentContentBlock, { type: 'text' }> => block.type === 'text')
    .map((block) => block.text)
    .join('');
}

function toWireMessages(messages: readonly MobileAgentMessage[]): OpenAIChatMessage[] {
  return messages.map((message) => {
    if (message.role === 'user') {
      return { role: 'user', content: textContent(message) };
    }
    if (message.role === 'tool') {
      return message.content.map((block) => ({
        role: 'tool',
        tool_call_id: block.toolCallId,
        content: block.content,
      }));
    }

    const toolCalls = message.content
      .filter((block): block is Extract<MobileAgentContentBlock, { type: 'tool_call' }> => block.type === 'tool_call')
      .map((block) => ({
        id: block.id,
        type: 'function',
        function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) },
      }));
    const text = textContent(message);
    return {
      role: 'assistant',
      content: text || null,
      ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
    };
  }).flat();
}

function objectValue(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`Invalid model response: ${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function parseAssistantMessage(payload: unknown): {
  message: MobileAgentAssistantMessage;
  finishReason: string | null;
} {
  const root = objectValue(payload, 'root');
  const choices = root.choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    throw new TypeError('Invalid model response: choices is missing');
  }
  const choice = objectValue(choices[0], 'choice');
  const wireMessage = objectValue(choice.message, 'message');
  const content: MobileAgentAssistantMessage['content'][number][] = [];
  if (typeof wireMessage.content === 'string') {
    if (wireMessage.content.length > 0) {
      content.push({ type: 'text', text: wireMessage.content });
    }
  } else if (wireMessage.content !== null && wireMessage.content !== undefined) {
    throw new TypeError('Invalid model response: message.content must be text or null');
  }

  if (wireMessage.tool_calls !== undefined && wireMessage.tool_calls !== null) {
    if (!Array.isArray(wireMessage.tool_calls)) {
      throw new TypeError('Invalid model response: tool_calls must be an array');
    }
    for (const rawCall of wireMessage.tool_calls) {
      const call = objectValue(rawCall, 'tool call');
      const fn = objectValue(call.function, 'tool call function');
      if (typeof call.id !== 'string' || typeof fn.name !== 'string' || typeof fn.arguments !== 'string') {
        throw new TypeError('Invalid model response: malformed tool call');
      }
      let input: unknown;
      try {
        input = JSON.parse(fn.arguments);
      } catch {
        throw new TypeError(`Invalid model response: tool arguments for ${fn.name} are not valid JSON`);
      }
      content.push({ type: 'tool_call', id: call.id, name: fn.name, input });
    }
  }
  if (content.length === 0) {
    throw new TypeError('Invalid model response: assistant message is empty');
  }
  return {
    message: { role: 'assistant', content },
    finishReason: typeof choice.finish_reason === 'string' ? choice.finish_reason : null,
  };
}

function toWireTools(tools: readonly MobileAgentTool[]): Array<Record<string, unknown>> {
  return tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
    },
  }));
}

function linkedAbortController(parent: AbortSignal | undefined, timeoutMs: number) {
  const controller = new AbortController();
  const onAbort = () => controller.abort(parent?.reason);
  if (parent?.aborted) onAbort();
  else parent?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => {
    const error = new Error('Model request timed out');
    error.name = 'TimeoutError';
    controller.abort(error);
  }, timeoutMs);
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer);
      parent?.removeEventListener('abort', onAbort);
    },
  };
}

/** Maps the provider-neutral runtime contract to OpenAI Chat Completions APIs. */
export function createOpenAICompatibleModel(options: OpenAICompatibleModelOptions): MobileAgentModel {
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  const model = options.model.trim();
  const apiKey = options.apiKey.trim();
  const timeoutMs = options.timeoutMs ?? 60_000;
  if (!model) throw new TypeError('model is required');
  if (!apiKey) throw new TypeError('apiKey is required');
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new RangeError('timeoutMs must be positive');

  return {
    async complete(request: MobileAgentModelRequest): Promise<MobileAgentModelResponse> {
      if (request.signal?.aborted) {
        const error = new Error('Model request cancelled');
        error.name = 'AbortError';
        throw request.signal.reason ?? error;
      }
      const linked = linkedAbortController(request.signal, timeoutMs);
      try {
        const response = await (options.fetch ?? globalThis.fetch)(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model,
            messages: toWireMessages(request.messages),
            tools: toWireTools(request.tools),
            tool_choice: 'auto',
          }),
          signal: linked.signal,
        });
        if (!response.ok) {
          // Do not include provider response bodies: gateways sometimes echo request headers or credentials.
          throw new Error(`Model API request failed with HTTP ${response.status}`);
        }
        const { message, finishReason } = parseAssistantMessage(await response.json());
        const hasToolCalls = message.content.some((block) => block.type === 'tool_call');
        const stopReason = finishReason === 'length'
          ? 'max_tokens'
          : hasToolCalls || finishReason === 'tool_calls'
            ? 'tool_use'
            : 'end_turn';
        return { message, stopReason };
      } catch (error) {
        if (linked.signal.aborted && linked.signal.reason instanceof Error) {
          throw linked.signal.reason;
        }
        throw error;
      } finally {
        linked.dispose();
      }
    },
  };
}
