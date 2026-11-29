import type { MobileAgentTool, MobileAgentToolExecutor } from '@cindy/mobile-agent-runtime';

export const MAX_TEXT_BYTES = 64 * 1024;
export const MAX_LIST_ENTRIES = 200;
export const WORKSPACE_DIRECTORY = 'mobile-agent-workspace';

export function utf8Bytes(text: string): number {
  let bytes = 0;
  for (const character of text) {
    const code = character.codePointAt(0)!;
    bytes += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
  }
  return bytes;
}

/** No URLs, encoding, platform separators, parent segments, or host-owned staging files. */
export function workspacePath(value: unknown, allowRoot = false): string {
  if (typeof value !== 'string' || value.length > 512) throw new Error('Invalid workspace path');
  if (allowRoot && (value === '' || value === '.')) return '';
  if (!value || /[\\:%\u0000-\u001f\u007f]/.test(value) || value.startsWith('/')) {
    throw new Error('Use a relative workspace path');
  }
  const parts = value.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || part.startsWith('.mobile-agent-'))) {
    throw new Error('Path is outside the allowed workspace');
  }
  return parts.join('/');
}

export interface WorkspaceIO {
  list(path: string, limit: number): Promise<{ entries: { name: string; type: 'file' | 'directory' }[]; truncated: boolean }>;
  read(path: string, maxBytes: number): Promise<string>;
  write(path: string, text: string, signal?: AbortSignal): Promise<void>;
  mkdir(path: string, signal?: AbortSignal): Promise<void>;
}
export interface WriteApproval {
  operation: 'write_file' | 'create_directory';
  path: string;
  /** Complete proposed text, never a shortened preview. */
  text?: string;
}
export type RequestWriteApproval = (request: WriteApproval, signal?: AbortSignal) => Promise<boolean>;

const pathSchema = { type: 'string', description: 'Relative path inside the private phone workspace, never a URI or parent path.' };
export const workspaceTools: MobileAgentTool[] = [
  { name: 'list_files', description: 'List up to 200 entries in the private phone workspace. Use an empty path for its root.', inputSchema: { type: 'object', properties: { path: pathSchema }, required: ['path'], additionalProperties: false } },
  { name: 'read_file', description: 'Read a UTF-8 text file in the private phone workspace, at most 64 KiB. No access to other phone files, credentials, or chat history.', inputSchema: { type: 'object', properties: { path: pathSchema }, required: ['path'], additionalProperties: false } },
  { name: 'write_file', description: 'Create or replace a UTF-8 text file of at most 64 KiB. Parent directory must exist. Each write requires the user to approve its exact path and full content.', inputSchema: { type: 'object', properties: { path: pathSchema, text: { type: 'string' } }, required: ['path', 'text'], additionalProperties: false } },
  { name: 'create_directory', description: 'Create a directory in the private phone workspace, with explicit user approval.', inputSchema: { type: 'object', properties: { path: pathSchema }, required: ['path'], additionalProperties: false } },
];

export function checkCancelled(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  const error = new Error('Cancelled');
  error.name = 'AbortError';
  throw error;
}

/** Serialize even when a model requests several tools in one turn: one approval at a time. */
export function createWorkspaceExecutor(io: WorkspaceIO, approve: RequestWriteApproval): MobileAgentToolExecutor {
  let queue: Promise<unknown> = Promise.resolve();
  return {
    execute(name, input, { signal }) {
      const operation = queue.then(async () => {
        checkCancelled(signal);
        if (!workspaceTools.some(tool => tool.name === name)) return { content: 'Unknown workspace tool', isError: true };
        if (!input || typeof input !== 'object' || Array.isArray(input)) return { content: 'Invalid tool input', isError: true };
        try {
          const fields = input as Record<string, unknown>;
          const allowed = name === 'write_file' ? ['path', 'text'] : ['path'];
          if (Object.keys(fields).some(key => !allowed.includes(key))) throw new Error('Unexpected input field');
          const path = workspacePath(fields.path, name === 'list_files');
          if (name === 'list_files') {
            const result = await io.list(path, MAX_LIST_ENTRIES);
            checkCancelled(signal);
            return { content: JSON.stringify(result) };
          }
          if (name === 'read_file') {
            const text = await io.read(path, MAX_TEXT_BYTES);
            checkCancelled(signal);
            if (utf8Bytes(text) > MAX_TEXT_BYTES || text.includes('\0')) throw new Error('File is not bounded text');
            return { content: text };
          }
          const text = fields.text;
          if (name === 'write_file' && (typeof text !== 'string' || utf8Bytes(text) > MAX_TEXT_BYTES || text.includes('\0'))) {
            throw new Error('Text must be at most 64 KiB');
          }
          const request: WriteApproval = name === 'write_file'
            ? { operation: 'write_file', path, text: text as string }
            : { operation: 'create_directory', path };
          const accepted = await approve(request, signal);
          checkCancelled(signal);
          if (!accepted) return { content: 'User denied the write. Do not repeat without a new user request.', isError: true };
          if (request.operation === 'write_file') await io.write(path, request.text!, signal);
          else await io.mkdir(path, signal);
          // Native commit is synchronous after the last cancellation check. An already committed
          // write remains successful; cancellation is not a promise to undo prior work.
          return { content: JSON.stringify({ operation: name, path, saved: true }) };
        } catch (error) {
          checkCancelled(signal);
          // Native filesystem errors can contain private host paths. Never expose them to the model.
          return { content: 'Workspace operation failed. Check the relative path, existing parent directory and 64 KiB text limit.', isError: true };
        }
      });
      queue = operation.catch(() => undefined);
      return operation;
    },
  };
}
