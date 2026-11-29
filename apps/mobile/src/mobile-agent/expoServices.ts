import { Directory, File, Paths } from 'expo-file-system';
import * as SecureStore from 'expo-secure-store';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import { isMobileAuthOwnerCurrent, type MobileAuthOwnerGeneration } from '../auth/authOwnerGeneration';
import { checkCancelled, MAX_TEXT_BYTES, utf8Bytes, WORKSPACE_DIRECTORY, workspacePath, type WorkspaceIO } from './workspace';
import { createAgentStore, MAX_HISTORY_BYTES, type PrivateStorage } from './storage';

function assertOwner(owner: MobileAuthOwnerGeneration): void {
  if (!owner.accountId || !owner.accountKey || owner.switching || !isMobileAuthOwnerCurrent(owner)) {
    throw new Error('Mobile Agent owner unavailable');
  }
}

/** SecureStore accepts only [A-Za-z0-9._-]; hash the full realm-qualified account key. */
export function mobileAgentApiKeyName(owner: MobileAuthOwnerGeneration): string {
  assertOwner(owner);
  return `cindy.mobile.agent.api-key.v1.${bytesToHex(sha256(utf8ToBytes(owner.accountKey)))}`;
}

function directoryAt(root: Directory, path: string): Directory {
  return path ? new Directory(root, ...path.split('/')) : root;
}
function fileAt(root: Directory, path: string): File {
  return new File(root, ...path.split('/'));
}

/** Both roots are app-private documents directories. Only workspaceRoot is ever given to tools. */
export function createExpoAgentServices(owner: MobileAuthOwnerGeneration) {
  // Capture a snapshot: callers cannot retarget an existing adapter by mutating its argument.
  owner = { ...owner };
  const keyName = mobileAgentApiKeyName(owner);
  const ownerHash = bytesToHex(sha256(utf8ToBytes(owner.accountKey)));
  // Legacy fixed roots/key are deliberately left untouched, without guessing their owner.
  const workspaceRoot = new Directory(Paths.document, `${WORKSPACE_DIRECTORY}-owners-v1`, ownerHash);
  const privateRoot = new Directory(Paths.document, 'mobile-agent-private-owners-v1', ownerHash);
  const io = <T>(operation: () => T): T => {
    assertOwner(owner);
    try { return operation(); }
    finally { assertOwner(owner); }
  };
  const asyncIO = async <T>(operation: () => Promise<T>): Promise<T> => {
    assertOwner(owner);
    try { return await operation(); }
    finally { assertOwner(owner); }
  };
  const ensureWorkspace = () => io(() => workspaceRoot.create({ intermediates: true, idempotent: true }));
  async function atomicWrite(directory: Directory, target: File, text: string, signal?: AbortSignal) {
    assertOwner(owner);
    const { writeAsStringAsync } = await import('expo-file-system/legacy');
    assertOwner(owner);
    checkCancelled(signal);
    const temporary = new File(directory, `.mobile-agent-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`);
    const temporaryUri = temporary.uri;
    try {
      await asyncIO(() => writeAsStringAsync(temporaryUri, text));
      checkCancelled(signal);
      // No await between this owner fence and synchronous publication of staged bytes.
      io(() => temporary.moveSync(target, { overwrite: true }));
    } finally {
      // A stale adapter cannot start more IO, even cleanup. Its hidden staging file
      // stays in the original owner's root and is never treated as committed data.
      if (isMobileAuthOwnerCurrent(owner)) {
        const leftover = new File(temporaryUri);
        if (io(() => leftover.exists)) io(() => leftover.delete());
      }
    }
  }
  const workspace: WorkspaceIO = {
    async list(relative, limit) {
      ensureWorkspace();
      const directory = directoryAt(workspaceRoot, workspacePath(relative, true));
      const items = io(() => directory.list()).filter(item => !item.name.startsWith('.mobile-agent-'));
      return {
        entries: items.slice(0, limit).map(item => ({ name: item.name, type: item instanceof Directory ? 'directory' : 'file' })),
        truncated: items.length > limit,
      };
    },
    async read(relative, maxBytes) {
      ensureWorkspace();
      const file = fileAt(workspaceRoot, workspacePath(relative));
      if (!io(() => file.exists) || io(() => file.size) > Math.min(maxBytes, MAX_TEXT_BYTES)) throw new Error('File unavailable or too large');
      const text = await asyncIO(() => file.text());
      assertOwner(owner);
      if (utf8Bytes(text) > maxBytes || text.includes('\0')) throw new Error('Not bounded text');
      return text;
    },
    async write(relative, text, signal) {
      assertOwner(owner);
      checkCancelled(signal);
      if (utf8Bytes(text) > MAX_TEXT_BYTES) throw new Error('Text too large');
      ensureWorkspace();
      const path = workspacePath(relative);
      const parent = directoryAt(workspaceRoot, path.split('/').slice(0, -1).join('/'));
      if (!io(() => parent.exists)) throw new Error('Parent directory missing');
      await atomicWrite(parent, fileAt(workspaceRoot, path), text, signal);
      assertOwner(owner);
    },
    async mkdir(relative, signal) {
      assertOwner(owner);
      checkCancelled(signal);
      ensureWorkspace();
      io(() => directoryAt(workspaceRoot, workspacePath(relative)).create({ intermediates: true, idempotent: true }));
    },
  };
  const files: PrivateStorage = {
    async read(name) {
      assertOwner(owner);
      const file = new File(privateRoot, `${name}.json`);
      if (!io(() => file.exists)) return null;
      if (io(() => file.size) > MAX_HISTORY_BYTES) throw new Error('Stored data too large');
      const text = await asyncIO(() => file.text());
      assertOwner(owner);
      return text;
    },
    async write(name, text) {
      io(() => privateRoot.create({ intermediates: true, idempotent: true }));
      await atomicWrite(privateRoot, new File(privateRoot, `${name}.json`), text);
      assertOwner(owner);
    },
  };
  const store = createAgentStore(files, {
    get: () => asyncIO(() => SecureStore.getItemAsync(keyName)),
    set: value => asyncIO(() => SecureStore.setItemAsync(keyName, value, { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY })),
    remove: () => asyncIO(() => SecureStore.deleteItemAsync(keyName)),
  });
  // Store parsing/aggregation may await several guarded ports or handle a port error.
  // Fence its public promises too, so a stale result can never escape the adapter.
  const guardedStore: typeof store = {
    load: () => asyncIO(() => store.load()),
    saveSettings: (...args) => asyncIO(() => store.saveSettings(...args)),
    getApiKey: (...args) => asyncIO(() => store.getApiKey(...args)),
    removeApiKey: () => asyncIO(() => store.removeApiKey()),
    saveMessages: (...args) => asyncIO(() => store.saveMessages(...args)),
  };
  return { workspace, store: guardedStore };
}
