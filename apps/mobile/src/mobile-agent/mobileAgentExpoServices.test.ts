import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getMobileAuthOwner, invalidateMobileAuthOwnerForSwitch, setMobileAuthOwner } from '../auth/authOwnerGeneration';
import { createExpoAgentServices } from './expoServices';

// Test value: production createExpoAgentServices must isolate workspace/history/keys
// by realm-qualified owner and fence late native IO (credentials-and-local-storage).
// Existing storage/controller tests inject their own ports, missing the Expo adapter.
// Minimal regression: A writes, B reads; or switch while one native write is pending.
// Tier: unit, native-adapter-only node environment, in-memory Expo FS/SecureStore.
// Measured standalone duration is recorded after the red/green run.
const native = vi.hoisted(() => ({
  files: new Map<string, string>(), directories: new Set<string>(), secrets: new Map<string, string>(),
  io: vi.fn(), beforeWrite: undefined as undefined | (() => Promise<void>),
  beforeRead: undefined as undefined | (() => Promise<void>),
  beforeSecret: undefined as undefined | (() => Promise<void>),
}));
vi.mock('expo-file-system', () => {
  const uriOf = (parts: ({ uri: string } | string)[]) => parts.map(part => typeof part === 'string' ? part : part.uri).join('/');
  class Directory {
    uri: string;
    constructor(...parts: ({ uri: string } | string)[]) { this.uri = uriOf(parts); }
    get name() { return this.uri.split('/').at(-1)!; }
    get exists() { native.io(); return native.directories.has(this.uri); }
    create() { native.io(); native.directories.add(this.uri); }
    list() {
      native.io();
      const direct = (uri: string) => uri.startsWith(`${this.uri}/`) && !uri.slice(this.uri.length + 1).includes('/');
      return [...[...native.directories].filter(direct).map(uri => new Directory(uri)), ...[...native.files.keys()].filter(direct).map(uri => new File(uri))];
    }
  }
  class File {
    uri: string;
    constructor(...parts: ({ uri: string } | string)[]) { this.uri = uriOf(parts); }
    get name() { return this.uri.split('/').at(-1)!; }
    get exists() { native.io(); return native.files.has(this.uri); }
    get size() { native.io(); return Buffer.byteLength(native.files.get(this.uri) ?? ''); }
    async text() { native.io(); const value = native.files.get(this.uri)!; await native.beforeRead?.(); return value; }
    moveSync(target: File) { native.io(); native.files.set(target.uri, native.files.get(this.uri)!); native.files.delete(this.uri); this.uri = target.uri; }
    delete() { native.io(); native.files.delete(this.uri); }
  }
  return { Directory, File, Paths: { document: 'file:///test-documents' } };
});
vi.mock('expo-file-system/legacy', () => ({
  writeAsStringAsync: async (uri: string, text: string) => {
    native.io(); native.files.set(uri, text); await native.beforeWrite?.();
  },
}));
vi.mock('expo-secure-store', () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'unlocked-device-only',
  getItemAsync: async (key: string) => { native.io(); const value = native.secrets.get(key) ?? null; await native.beforeSecret?.(); return value; },
  setItemAsync: async (key: string, value: string) => { native.io(); native.secrets.set(key, value); await native.beforeSecret?.(); },
  deleteItemAsync: async (key: string) => { native.io(); native.secrets.delete(key); await native.beforeSecret?.(); },
}));
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
const settings = { baseUrl: 'https://api.example.invalid/v1', model: 'test-model' };
const messages = [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'private A' }] }];
function services(id = 'account-A', realm: 'global' | 'cn' = 'global') {
  setMobileAuthOwner(id, realm);
  return createExpoAgentServices(getMobileAuthOwner());
}

beforeEach(() => {
  setMobileAuthOwner(null);
  native.files.clear(); native.directories.clear(); native.secrets.clear(); native.io.mockClear();
  native.beforeWrite = undefined; native.beforeRead = undefined; native.beforeSecret = undefined;
});

describe('Expo Agent owner-scoped native persistence', () => {
  it('isolates A/B and equal IDs in different realms, and restores A with a fresh generation', async () => {
    const a = services();
    const digest = createHash('sha256').update(getMobileAuthOwner().accountKey).digest('hex');
    await a.workspace.write('note.txt', 'workspace A');
    await a.store.saveSettings(settings, 'invalid-test-key-A');
    await a.store.saveMessages(messages);
    expect([...native.files.keys()].every(uri => uri.includes(digest))).toBe(true);
    expect([...native.secrets.keys()]).toEqual([`cindy.mobile.agent.api-key.v1.${digest}`]);
    for (const [id, realm] of [['account-B', 'global'], ['account-A', 'cn']] as const) {
      const other = services(id, realm);
      await expect(other.workspace.list('', 20)).resolves.toEqual({ entries: [], truncated: false });
      await expect(other.workspace.read('note.txt', 100)).rejects.toThrow();
      await expect(other.store.load()).resolves.toMatchObject({ messages: [], hasApiKey: false });
      await other.workspace.write('note.txt', `${id}-${realm}`);
      await other.store.saveSettings({ ...settings, model: realm }, `invalid-test-${id}-${realm}`);
      await other.store.saveMessages([]);
    }
    expect(native.secrets.size).toBe(3);
    const back = services();
    await expect(back.workspace.read('note.txt', 100)).resolves.toBe('workspace A');
    await expect(back.store.load()).resolves.toMatchObject({ settings, messages, hasApiKey: true });
    await expect(back.store.getApiKey(settings)).resolves.toBe('invalid-test-key-A');
    await back.store.removeApiKey();
    expect(native.secrets.size).toBe(2);
    await expect(a.workspace.read('note.txt', 100)).rejects.toThrow();
  });

  it('leaves the legacy fixed roots and key unclaimed', async () => {
    const legacyWorkspace = 'file:///test-documents/mobile-agent-workspace';
    const legacyPrivate = 'file:///test-documents/mobile-agent-private-v1';
    native.directories.add(legacyWorkspace); native.directories.add(legacyPrivate);
    native.files.set(`${legacyWorkspace}/old.txt`, 'legacy workspace');
    native.files.set(`${legacyPrivate}/conversation.json`, JSON.stringify(messages));
    native.secrets.set('cindy.mobile.agent.api-key.v1', 'invalid-legacy-key');
    const agent = services();
    await expect(agent.store.load()).resolves.toMatchObject({ messages: [], hasApiKey: false });
    await expect(agent.workspace.list('', 20)).resolves.toEqual({ entries: [], truncated: false });
    await agent.store.saveSettings(settings, 'invalid-new-key');
    await agent.store.removeApiKey();
    expect(native.secrets.get('cindy.mobile.agent.api-key.v1')).toBe('invalid-legacy-key');
    expect(native.files.get(`${legacyWorkspace}/old.txt`)).toBe('legacy workspace');
    expect(native.files.get(`${legacyPrivate}/conversation.json`)).toBe(JSON.stringify(messages));
  });

  it('rejects unauthenticated and switching owners before native IO', () => {
    expect(() => createExpoAgentServices(getMobileAuthOwner())).toThrow();
    invalidateMobileAuthOwnerForSwitch();
    expect(() => createExpoAgentServices(getMobileAuthOwner())).toThrow();
    expect(native.io).not.toHaveBeenCalled();
  });

  it('rejects every stale adapter operation without starting native IO', async () => {
    const a = services();
    setMobileAuthOwner('account-B');
    const results = await Promise.allSettled([
      a.workspace.list('', 10), a.workspace.read('a', 10), a.workspace.write('a', 'x'), a.workspace.mkdir('dir'),
      a.store.load(), a.store.getApiKey(settings), a.store.removeApiKey(), a.store.saveSettings(settings, 'invalid-key'), a.store.saveMessages([]),
    ]);
    expect(results.every(result => result.status === 'rejected')).toBe(true);
    expect(native.io).not.toHaveBeenCalled();
  });

  it.each(['workspace', 'private'] as const)('cancels %s atomic commit if the owner switches during staging', async kind => {
    const a = services();
    if (kind === 'workspace') await a.workspace.write('note.txt', 'original');
    else await a.store.saveMessages(messages);
    const originalFiles = new Map(native.files);
    const entered = deferred(); const release = deferred();
    native.beforeWrite = () => { entered.resolve(); return release.promise; };
    const pending = kind === 'workspace' ? a.workspace.write('note.txt', 'late') : a.store.saveMessages([]);
    const result = pending.then(() => 'committed', () => 'cancelled');
    await entered.promise;
    invalidateMobileAuthOwnerForSwitch();
    setMobileAuthOwner('account-A'); // Same key after a switch still invalidates the old generation.
    release.resolve();
    expect(await result).toBe('cancelled');
    for (const [uri, value] of originalFiles) expect(native.files.get(uri)).toBe(value);
    expect([...native.files.keys()].filter(uri => !uri.includes('/.mobile-agent-'))).toEqual([...originalFiles.keys()]);
  });

  it.each(['workspace', 'private', 'secret'] as const)('discards a late %s read after switching', async kind => {
    const a = services();
    await a.workspace.write('note.txt', 'private text');
    await a.store.saveSettings(settings, 'invalid-test-key');
    await a.store.saveMessages(messages);
    const entered = deferred(); const release = deferred();
    const pause = () => { entered.resolve(); return release.promise; };
    if (kind === 'secret') native.beforeSecret = pause;
    else native.beforeRead = pause;
    const pending = kind === 'workspace' ? a.workspace.read('note.txt', 100) : kind === 'private' ? a.store.load() : a.store.getApiKey(settings);
    const result = pending.then(() => 'returned', () => 'cancelled');
    await entered.promise; setMobileAuthOwner('account-B'); release.resolve();
    expect(await result).toBe('cancelled');
  });

  it('stops after an in-flight SecureStore write instead of publishing settings for a stale owner', async () => {
    const a = services();
    const entered = deferred(); const release = deferred();
    native.beforeSecret = () => { entered.resolve(); return release.promise; };
    const result = a.store.saveSettings(settings, 'invalid-test-key').then(() => 'saved', () => 'cancelled');
    await entered.promise; setMobileAuthOwner('account-B'); release.resolve();
    expect(await result).toBe('cancelled');
    expect(native.files.size).toBe(0);
    native.beforeSecret = undefined;
    await expect(services('account-B').store.getApiKey(settings)).resolves.toBeNull();
  });
});
