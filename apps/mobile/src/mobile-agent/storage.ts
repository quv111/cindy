import type { MobileAgentMessage } from '@cindy/mobile-agent-runtime';
import { utf8Bytes } from './workspace';

export interface AgentSettings { baseUrl: string; model: string }
export const defaultSettings: AgentSettings = { baseUrl: 'https://api.openai.com/v1', model: '' };
export const MAX_HISTORY_BYTES = 2 * 1024 * 1024;
export interface PrivateStorage {
  read(name: 'settings' | 'conversation'): Promise<string | null>;
  write(name: 'settings' | 'conversation', text: string): Promise<void>;
}
export interface SecretStorage {
  get(): Promise<string | null>;
  set(value: string): Promise<void>;
  remove(): Promise<void>;
}

export function validateSettings(input: AgentSettings): AgentSettings {
  const baseUrl = input.baseUrl.trim().replace(/\/+$/, '');
  const url = new URL(baseUrl);
  // Keys may only travel over authenticated TLS; no URL credentials/query secrets in config.
  if (!['https:', 'http:'].includes(url.protocol) || (url.protocol === 'http:' && !['localhost', '127.0.0.1', '::1'].includes(url.hostname)) || url.username || url.password || url.search || url.hash || !url.hostname) {
    throw new Error('Use HTTPS or a loopback HTTP API base URL without credentials, query or fragment');
  }
  const model = input.model.trim();
  if (!model || model.length > 200 || baseUrl.length > 2048) throw new Error('Invalid model configuration');
  return { baseUrl, model };
}

export function validateMessages(value: unknown): MobileAgentMessage[] {
  if (!Array.isArray(value) || value.length > 2000) throw new Error('Invalid conversation');
  let pending = new Set<string>();
  const messages: MobileAgentMessage[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.content)) throw new Error('Invalid conversation');
    if (!['user', 'assistant', 'tool'].includes(raw.role)) throw new Error('Invalid role');
    if (pending.size && raw.role !== 'tool') throw new Error('Unpaired tool call');
    const content = raw.content.map((block: Record<string, unknown>) => {
      if (!block || typeof block !== 'object') throw new Error('Invalid message block');
      if (block.type === 'text' && raw.role !== 'tool' && typeof block.text === 'string') {
        return { type: 'text' as const, text: block.text };
      }
      if (block.type === 'tool_call' && raw.role === 'assistant' && typeof block.id === 'string' && typeof block.name === 'string' && !pending.has(block.id)) {
        pending.add(block.id);
        return { type: 'tool_call' as const, id: block.id, name: block.name, input: block.input };
      }
      if (block.type === 'tool_result' && raw.role === 'tool' && typeof block.toolCallId === 'string' && typeof block.content === 'string' && pending.delete(block.toolCallId)) {
        return { type: 'tool_result' as const, toolCallId: block.toolCallId, content: block.content, isError: block.isError === true };
      }
      throw new Error('Invalid message block');
    });
    messages.push({ role: raw.role, content } as MobileAgentMessage);
  }
  if (pending.size) throw new Error('Unpaired tool call');
  return messages;
}

interface BoundCredential extends AgentSettings { version: 2; apiKey: string | null }

async function readCredential(secrets: SecretStorage): Promise<BoundCredential | null> {
  const text = await secrets.get();
  if (text === null) return null;
  try {
    const value = JSON.parse(text) as Partial<BoundCredential>;
    if (value.version !== 2 || typeof value.baseUrl !== 'string' || typeof value.model !== 'string' || (value.apiKey !== null && (typeof value.apiKey !== 'string' || !value.apiKey || value.apiKey.length > 4096 || /[\r\n]/.test(value.apiKey)))) return null;
    return { ...validateSettings({ baseUrl: value.baseUrl, model: value.model }), version: 2, apiKey: value.apiKey };
  } catch {
    // A pre-binding or corrupt SecureStore value is never auto-claimed by an account.
    return null;
  }
}

export function createAgentStore(files: PrivateStorage, secrets: SecretStorage) {
  let writes: Promise<void> = Promise.resolve();
  const write = (name: 'settings' | 'conversation', text: string) => {
    const next = writes.catch(() => undefined).then(() => files.write(name, text));
    writes = next;
    return next;
  };
  return {
    async load() {
      const [settingsText, historyText, credential] = await Promise.all([files.read('settings'), files.read('conversation'), readCredential(secrets)]);
      let settings = defaultSettings;
      if (settingsText !== null) settings = validateSettings(JSON.parse(settingsText) as AgentSettings);
      if (historyText !== null && utf8Bytes(historyText) > MAX_HISTORY_BYTES) throw new Error('Conversation too large');
      // Any read/parse error is surfaced; callers must not overwrite unreadable history with [].
      const messages = historyText === null ? [] : validateMessages(JSON.parse(historyText));
      const matched = credential && credential.baseUrl === settings.baseUrl && credential.model === settings.model ? credential : null;
      return { settings, messages, hasApiKey: Boolean(matched?.apiKey) };
    },
    async saveSettings(input: AgentSettings, replacementKey?: string) {
      const settings = validateSettings(input);
      const previous = await readCredential(secrets);
      const key = replacementKey === undefined ? previous?.apiKey ?? null : replacementKey.trim();
      if (replacementKey !== undefined && (!key || key.length > 4096 || /[\r\n]/.test(key))) throw new Error('Invalid API key');
      // SecureStore binds the key to its exact destination. If either persistence step
      // fails or the process exits between them, mismatched records cannot authorize a request.
      await secrets.set(JSON.stringify({ version: 2, ...settings, apiKey: key } satisfies BoundCredential));
      await write('settings', JSON.stringify({ baseUrl: settings.baseUrl, model: settings.model }));
      return settings;
    },
    async getApiKey(settings: AgentSettings) {
      const credential = await readCredential(secrets);
      return credential?.baseUrl === settings.baseUrl && credential.model === settings.model ? credential.apiKey : null;
    },
    removeApiKey: () => secrets.remove(),
    async saveMessages(messages: readonly MobileAgentMessage[]) {
      const text = JSON.stringify(validateMessages(messages));
      if (utf8Bytes(text) > MAX_HISTORY_BYTES) throw new Error('Conversation too large');
      await write('conversation', text);
    },
  };
}
export type AgentStore = ReturnType<typeof createAgentStore>;
