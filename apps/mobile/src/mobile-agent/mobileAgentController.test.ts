import { describe, expect, it, vi } from 'vitest';
import { createAgentController } from './controller';
import { createAgentStore, validateMessages, type AgentSettings, type PrivateStorage, type SecretStorage } from './storage';
import type { RequestWriteApproval, WorkspaceIO } from './workspace';
import type { MobileAgentAssistantMessage, MobileAgentModel, MobileAgentModelResponse } from '@cindy/mobile-agent-runtime';

// Unit contract: createAgentController must persist before side effects, reject duplicate
// sends, and leave valid history after cancellation. No prior Mobile controller covered
// these boundaries; minimal cases are one deferred model turn and one pending approval.
// In-memory injected IO keeps this file independent of native APIs and real timers.
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function fixture(model: MobileAgentModel, approve: RequestWriteApproval = async () => true) {
  const disk = new Map<string, string>();
  let secret: string | null = JSON.stringify({ version: 2, ...settings, apiKey: 'invalid-test-key' });
  const files: PrivateStorage = { read: async name => disk.get(name) ?? null, write: async (name, text) => { disk.set(name, text); } };
  const secrets: SecretStorage = { get: async () => secret, set: async value => { secret = value; }, remove: async () => { secret = null; } };
  const store = createAgentStore(files, secrets);
  const write = vi.fn(async () => undefined);
  const workspace: WorkspaceIO = { list: async () => ({ entries: [], truncated: false }), read: async () => '', write, mkdir: async () => undefined };
  const controller = createAgentController({ store, workspace, approve, model: () => model });
  return { disk, controller, write };
}
const settings: AgentSettings = { baseUrl: 'https://api.example.test/v1', model: 'sample' };
const finalMessage: MobileAgentAssistantMessage = { role: 'assistant', content: [{ type: 'text', text: 'done' }] };
const toolCall: MobileAgentAssistantMessage = { role: 'assistant', content: [{ type: 'tool_call', id: 'c1', name: 'write_file', input: { path: 'a', text: 'x' } }] };

describe('local Agent controller', () => {
  // Credential/local-storage rule: a failed B/KB save must never send KB to A.
  // Existing happy paths miss split-store failures; unit production controller entry,
  // minimal input is one rejected settings write between two configured endpoints.
  it('blocks sending after a partial settings save, including after reopening the store', async () => {
    const disk = new Map<string, string>();
    let secret: string | null = null;
    let failSettings = false;
    const files: PrivateStorage = {
      read: async name => disk.get(name) ?? null,
      write: async (name, value) => {
        if (name === 'settings' && failSettings) throw new Error('Disk full');
        disk.set(name, value);
      },
    };
    const secrets: SecretStorage = { get: async () => secret, set: async value => { secret = value; }, remove: async () => { secret = null; } };
    const modelFactory = vi.fn((): MobileAgentModel => ({ complete: async () => ({ message: finalMessage, stopReason: 'end_turn' }) }));
    const workspace: WorkspaceIO = { list: async () => ({ entries: [], truncated: false }), read: async () => '', write: async () => undefined, mkdir: async () => undefined };
    const create = () => createAgentController({ store: createAgentStore(files, secrets), workspace, approve: async () => true, model: modelFactory });
    const first = create();
    await first.initialize();
    await first.saveSettings(settings, 'invalid-old-key');
    failSettings = true;
    expect(await first.saveSettings({ baseUrl: 'https://other.example.test/v1', model: 'other' }, 'invalid-new-key')).toBe(false);
    await first.send('must not send');
    const reopened = create();
    await reopened.initialize();
    await reopened.send('still must not send');
    expect(modelFactory).not.toHaveBeenCalled();
    expect(reopened.getSnapshot().hasApiKey).toBe(false);
  });

  // Owner-generation rule: a switch while the key read is pending must fence the
  // next network request; previous cancellation case only covered an approval.
  it('does not start a request after its owner changes during credential loading', async () => {
    const keyRead = deferred<string | null>();
    const entered = deferred<void>();
    const store = createAgentStore({ read: async () => null, write: async () => undefined }, { get: async () => null, set: async () => undefined, remove: async () => undefined });
    vi.spyOn(store, 'load').mockResolvedValue({ settings, messages: [], hasApiKey: true });
    vi.spyOn(store, 'getApiKey').mockImplementation(() => { entered.resolve(); return keyRead.promise; });
    let current = true;
    const factory = vi.fn((): MobileAgentModel => ({ complete: async () => ({ message: finalMessage, stopReason: 'end_turn' }) }));
    const controller = createAgentController({ store, workspace: { list: async () => ({ entries: [], truncated: false }), read: async () => '', write: async () => undefined, mkdir: async () => undefined }, approve: async () => true, model: factory, isCurrent: () => current });
    await controller.initialize();
    const sending = controller.send('request');
    await entered.promise;
    current = false;
    keyRead.resolve('invalid-test-key');
    await sending;
    expect(factory).not.toHaveBeenCalled();
  });
  it('persists a complete tool exchange and rejects a duplicate send', async () => {
    const entered = deferred<void>();
    const reply = deferred<MobileAgentModelResponse>();
    const complete = vi.fn<MobileAgentModel['complete']>()
      .mockImplementationOnce(() => { entered.resolve(); return reply.promise; })
      .mockResolvedValueOnce({ message: finalMessage, stopReason: 'end_turn' });
    const { controller, disk, write } = fixture({ complete });
    await controller.initialize();
    await controller.saveSettings(settings);
    const first = controller.send('first request');
    expect(controller.getSnapshot().busy).toBe(true);
    expect(await controller.send('second request')).toBe(false);
    await entered.promise;
    expect(JSON.parse(disk.get('conversation')!)).toEqual(controller.getSnapshot().messages);
    expect(controller.getSnapshot().messages[0]).toMatchObject({ role: 'user', content: [{ text: 'first request' }] });
    reply.resolve({ message: toolCall, stopReason: 'tool_use' });
    await first;
    expect(write).toHaveBeenCalledTimes(1);
    expect(validateMessages(JSON.parse(disk.get('conversation')!))).toHaveLength(4);
    expect(complete.mock.calls[1][0].messages.map(message => message.role)).toEqual(['user', 'assistant', 'tool']);
    expect(controller.getSnapshot().messages.at(-1)).toEqual(finalMessage);
  });

  it('cancels pending approval and removes its unmatched tool call while keeping the durable user turn', async () => {
    const approvalEntered = deferred<void>();
    const approve: RequestWriteApproval = (_request, signal) => new Promise(resolve => {
      signal!.addEventListener('abort', () => resolve(false), { once: true });
      approvalEntered.resolve();
    });
    const model: MobileAgentModel = { complete: vi.fn<MobileAgentModel['complete']>(async () => ({ message: toolCall, stopReason: 'tool_use' })) };
    const { controller, disk, write } = fixture(model, approve);
    await controller.initialize();
    await controller.saveSettings(settings);
    const sending = controller.send('request');
    await approvalEntered.promise;
    expect(controller.getSnapshot().messages).toHaveLength(2);
    controller.cancel();
    await sending;
    expect(write).not.toHaveBeenCalled();
    expect(controller.getSnapshot().messages).toHaveLength(1);
    expect(controller.getSnapshot().notice).toBe('cancelled');
    expect(validateMessages(JSON.parse(disk.get('conversation')!))).toEqual(controller.getSnapshot().messages);
  });

  it('reports generic API failure without reflecting credentials, response text or private paths', async () => {
    const model: MobileAgentModel = { complete: async () => { throw new Error('Bearer invalid-test-key /private/user/file https://example.test?token=private'); } };
    const { controller } = fixture(model);
    await controller.initialize();
    await controller.saveSettings(settings);
    await controller.send('request');
    expect(controller.getSnapshot().notice).toBe('runFailed');
    expect(controller.getSnapshot().errorDetail).toBeNull();
    expect(controller.getSnapshot().messages).toHaveLength(1);
  });
});
