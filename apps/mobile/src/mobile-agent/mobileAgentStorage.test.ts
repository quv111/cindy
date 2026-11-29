import { describe, expect, it, vi } from 'vitest';
import { createAgentStore, validateMessages } from './storage';
import { createWorkspaceExecutor, MAX_TEXT_BYTES, utf8Bytes, workspacePath, type WorkspaceIO } from './workspace';

function memoryFiles(initial: Record<string, string | null> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    read: vi.fn(async (name: 'settings' | 'conversation') => values.get(name) ?? null),
    write: vi.fn(async (name: 'settings' | 'conversation', value: string) => { values.set(name, value); }),
  };
}
function memorySecrets() {
  let key: string | null = null;
  return {
    get: vi.fn(async () => key),
    set: vi.fn(async (value: string) => { key = value; }),
    remove: vi.fn(async () => { key = null; }),
  };
}
function memoryWorkspace(): WorkspaceIO & { written: Map<string, string>; directories: Set<string> } {
  const written = new Map<string, string>();
  const directories = new Set<string>();
  return {
    written, directories,
    list: async path => ({ entries: [...written.keys()].filter(file => file.startsWith(path)).map(name => ({ name, type: 'file' as const })), truncated: false }),
    read: async path => { const value = written.get(path); if (value === undefined) throw new Error('missing'); return value; },
    write: async (path, text) => { written.set(path, text); },
    mkdir: async path => { directories.add(path); },
  };
}

describe('local Agent workspace and private persistence', () => {
  it('rejects traversal, URL-like paths and reserved staging names before IO', () => {
    for (const value of ['../outside', 'a/../../b', '/absolute', 'C:/file', 'a\\b', '%2e%2e/secret', 'a//b', '.mobile-agent-file']) {
      expect(() => workspacePath(value)).toThrow();
    }
    expect(workspacePath('', true)).toBe('');
  });

  it('bounds UTF-8 writes and never mutates after denied or cancelled approval', async () => {
    const io = memoryWorkspace();
    const approve = vi.fn(async () => false);
    const executor = createWorkspaceExecutor(io, approve);
    const denied = await executor.execute('write_file', { path: 'notes.txt', text: 'safe' }, {});
    expect(denied.isError).toBe(true);
    expect(io.written.size).toBe(0);
    expect(approve).toHaveBeenCalledWith({ operation: 'write_file', path: 'notes.txt', text: 'safe' }, undefined);
    const tooLarge = await executor.execute('write_file', { path: 'notes.txt', text: '🙂'.repeat(MAX_TEXT_BYTES / 4 + 1) }, {});
    expect(tooLarge.isError).toBe(true);
    expect(approve).toHaveBeenCalledTimes(1);
    expect(utf8Bytes('🙂')).toBe(4);

    const abort = new AbortController();
    abort.abort();
    await expect(executor.execute('create_directory', { path: 'new' }, { signal: abort.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(io.directories.size).toBe(0);
  });

  it('serializes independent approval gates to prevent overlapping writes', async () => {
    const io = memoryWorkspace();
    let releaseFirst!: (accepted: boolean) => void;
    let activeApprovals = 0;
    let peakApprovals = 0;
    const approve = vi.fn(async () => {
      activeApprovals += 1;
      peakApprovals = Math.max(peakApprovals, activeApprovals);
      if (approve.mock.calls.length === 1) await new Promise<boolean>(resolve => { releaseFirst = resolve; });
      activeApprovals -= 1;
      return true;
    });
    const executor = createWorkspaceExecutor(io, approve);
    const first = executor.execute('write_file', { path: 'a.txt', text: 'A' }, {});
    const second = executor.execute('write_file', { path: 'b.txt', text: 'B' }, {});
    await Promise.resolve();
    expect(approve).toHaveBeenCalledTimes(1);
    releaseFirst(true);
    await Promise.all([first, second]);
    expect(peakApprovals).toBe(1);
    expect(io.written).toEqual(new Map([['a.txt', 'A'], ['b.txt', 'B']]));
  });

  it('keeps the API key out of ordinary files and refuses corrupted history without replacing it', async () => {
    const files = memoryFiles();
    const secrets = memorySecrets();
    const store = createAgentStore(files, secrets);
    await store.saveSettings({ baseUrl: 'https://api.example.test/v1', model: 'sample' }, 'secret-key');
    expect(secrets.set).toHaveBeenCalledWith(JSON.stringify({
      version: 2,
      baseUrl: 'https://api.example.test/v1',
      model: 'sample',
      apiKey: 'secret-key',
    }));
    expect(files.values.get('settings')).not.toContain('secret-key');
    await expect(store.load()).resolves.toMatchObject({ hasApiKey: true, messages: [] });
    files.values.set('conversation', '{broken');
    await expect(store.load()).rejects.toThrow();
    expect(files.values.get('conversation')).toBe('{broken');
  });

  it('validates complete tool call/result pairs rather than saving an orphaned call', () => {
    expect(() => validateMessages([{ role: 'assistant', content: [{ type: 'tool_call', id: 'call-1', name: 'write_file', input: {} }] }])).toThrow('Unpaired tool call');
    expect(validateMessages([
      { role: 'assistant', content: [{ type: 'tool_call', id: 'call-1', name: 'write_file', input: {} }] },
      { role: 'tool', content: [{ type: 'tool_result', toolCallId: 'call-1', content: 'saved' }] },
    ])).toHaveLength(2);
  });
});
