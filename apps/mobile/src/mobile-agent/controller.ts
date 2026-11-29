import { createOpenAICompatibleModel, runMobileAgent, type MobileAgentEvent, type MobileAgentMessage, type MobileAgentModel } from '@cindy/mobile-agent-runtime';
import type { AgentSettings, AgentStore } from './storage';
import { defaultSettings, MAX_HISTORY_BYTES } from './storage';
import { createWorkspaceExecutor, utf8Bytes, workspaceTools, type RequestWriteApproval, type WorkspaceIO } from './workspace';

export interface AgentState {
  ready: boolean;
  busy: boolean;
  settings: AgentSettings;
  hasApiKey: boolean;
  messages: readonly MobileAgentMessage[];
  notice: 'loadFailed' | 'saveFailed' | 'runFailed' | 'cancelled' | 'configureFirst' | 'historyFull' | 'cleared' | null;
  errorDetail: string | null;
}
export function createAgentController(dependencies: {
  store: AgentStore;
  workspace: WorkspaceIO;
  approve: RequestWriteApproval;
  model?: (settings: AgentSettings, apiKey: string) => MobileAgentModel;
  isCurrent?: () => boolean;
}) {
  let state: AgentState = { ready: false, busy: false, settings: defaultSettings, hasApiKey: false, messages: [], notice: null, errorDetail: null };
  const listeners = new Set<() => void>();
  let active: AbortController | null = null;
  let initializing: Promise<void> | null = null;
  let disposed = false;
  const isCurrent = dependencies.isCurrent ?? (() => true);
  const valid = () => !disposed && isCurrent();
  const update = (patch: Partial<AgentState>) => {
    if (!valid()) return;
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  };
  const executor = createWorkspaceExecutor(dependencies.workspace, dependencies.approve);
  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    initialize(): Promise<void> {
      if (!valid()) return Promise.resolve();
      if (initializing) return initializing;
      initializing = dependencies.store.load().then(value => {
        if (valid()) update({ ...value, ready: true, notice: null });
      }).catch(() => { if (valid()) update({ notice: 'loadFailed', ready: false }); initializing = null; });
      return initializing;
    },
    async saveSettings(settings: AgentSettings, replacementKey?: string) {
      if (!valid() || !state.ready || state.busy) return false;
      update({ busy: true, notice: null, errorDetail: null });
      try {
        const saved = await dependencies.store.saveSettings(settings, replacementKey);
        if (!valid()) return false;
        const apiKey = await dependencies.store.getApiKey(saved);
        if (!valid()) return false;
        update({ settings: saved, hasApiKey: Boolean(apiKey) });
        return true;
      } catch { update({ notice: 'saveFailed', errorDetail: null }); return false; }
      finally { update({ busy: false }); }
    },
    async removeKey() {
      if (!valid() || !state.ready || state.busy) return;
      update({ busy: true, notice: null, errorDetail: null });
      try { await dependencies.store.removeApiKey(); if (valid()) update({ hasApiKey: false }); }
      catch { update({ notice: 'saveFailed', errorDetail: null }); }
      finally { update({ busy: false }); }
    },
    async clear() {
      if (!valid() || !state.ready || state.busy) return;
      update({ busy: true, notice: null, errorDetail: null });
      try {
        await dependencies.store.saveMessages([]);
        if (valid()) update({ messages: [], notice: 'cleared' });
      } catch { update({ notice: 'saveFailed', errorDetail: null }); }
      finally { update({ busy: false }); }
    },
    cancel() { active?.abort(); },
    dispose() {
      if (disposed) return;
      disposed = true;
      active?.abort();
      active = null;
      listeners.clear();
    },
    async send(text: string): Promise<boolean> {
      if (!valid() || !state.ready || state.busy || !text.trim()) return false;
      if (!state.hasApiKey || !state.settings.model) { update({ notice: 'configureFirst' }); return false; }
      if (utf8Bytes(text) > 64 * 1024 || state.messages.length > 1800 || utf8Bytes(JSON.stringify(state.messages)) > MAX_HISTORY_BYTES - 256 * 1024) {
        update({ notice: 'historyFull' }); return false;
      }
      const controller = new AbortController();
      active = controller;
      const settings = state.settings;
      const baseline: MobileAgentMessage[] = [...state.messages, { role: 'user', content: [{ type: 'text', text }] }];
      update({ busy: true, notice: null, errorDetail: null });
      let accepted = false;
      const ensureCurrent = () => {
        if (!valid() || controller.signal.aborted) throw new Error('Cancelled');
      };
      try {
        // A durable user message precedes requests or any workspace side effect.
        await dependencies.store.saveMessages(baseline);
        ensureCurrent();
        accepted = true;
        update({ messages: baseline });
        const apiKey = await dependencies.store.getApiKey(settings);
        ensureCurrent();
        if (!apiKey) { update({ hasApiKey: false }); throw new Error('Missing key'); }
        const model = (dependencies.model ?? ((modelSettings, key) => createOpenAICompatibleModel({ ...modelSettings, apiKey: key })))(settings, apiKey);
        ensureCurrent();
        const onEvent = (event: MobileAgentEvent) => {
          if (!valid() || active !== controller || controller.signal.aborted) return;
          if (event.type === 'assistant_message') update({ messages: [...state.messages, event.message] });
          if (event.type === 'tool_finished') update({ messages: [...state.messages, {
            role: 'tool', content: [{ type: 'tool_result', toolCallId: event.id, content: event.content, isError: event.isError }],
          }] });
        };
        const messages = await runMobileAgent({ model, executor, tools: workspaceTools, messages: baseline, maxTurns: 12, signal: controller.signal, onEvent });
        ensureCurrent();
        update({ messages });
        ensureCurrent();
        await dependencies.store.saveMessages(messages);
        ensureCurrent();
      } catch {
        // Never send an orphan tool_call on a subsequent request. Workspace writes already
        // approved and committed are not undone. Only localized failure categories reach UI;
        // native/model error messages may contain credentials or private filesystem paths.
        if (accepted) update({ messages: baseline });
        update({ notice: !accepted ? 'saveFailed' : controller.signal.aborted ? 'cancelled' : 'runFailed', errorDetail: null });
      } finally {
        if (active === controller) { active = null; update({ busy: false }); }
      }
      return accepted && valid();
    },
  };
}
