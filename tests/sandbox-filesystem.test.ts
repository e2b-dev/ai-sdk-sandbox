import type { Experimental_SandboxSession } from '@ai-sdk/provider-utils';
import type { EntryInfo, Sandbox } from 'e2b';
import { FileNotFoundError, FileType, InvalidArgumentError } from 'e2b';
import { describe, expect, it, vi } from 'vitest';
import { E2BNetworkSandboxSession } from '../src/e2b-network-sandbox-session';

// INT-238: stat / listDirectory / deleteFile / spawn({ stdin }) became part of
// the AI SDK `SandboxSession` contract. Harness Pi calls `listDirectory` on
// every turn, and crashed with "sandbox.listDirectory is not a function".

type FakeNode =
  | { kind: 'file'; size: number }
  | { kind: 'dir' }
  | { kind: 'symlink'; target: string };

/**
 * In-memory stand-in for `sandbox.files` that answers like envd does:
 * `getInfo`/`list` lstat each path, so a symlink reports its target's type
 * (undefined when dangling), its own size, and `symlinkTarget`; `remove` is
 * `os.RemoveAll` (recursive, no error when missing).
 */
function makeFakeFiles(tree: Record<string, FakeNode>) {
  const nodes = new Map(Object.entries(tree));
  const entry = (path: string): EntryInfo => {
    const node = nodes.get(path)!;
    const name = path.split('/').pop()!;
    if (node.kind === 'symlink') {
      const target = nodes.get(node.target);
      return {
        name,
        path,
        type:
          target?.kind === 'file' ? FileType.FILE : target?.kind === 'dir' ? FileType.DIR : undefined,
        size: node.target.length,
        symlinkTarget: node.target,
      } as EntryInfo;
    }
    return {
      name,
      path,
      type: node.kind === 'file' ? FileType.FILE : FileType.DIR,
      size: node.kind === 'file' ? node.size : 4096,
    } as EntryInfo;
  };
  return {
    getInfo: vi.fn(async (path: string) => {
      if (!nodes.has(path)) throw new FileNotFoundError(`file not found: ${path}`);
      return entry(path);
    }),
    list: vi.fn(async (path: string, _opts?: { depth?: number }) => {
      const node = nodes.get(path);
      if (node == null) throw new FileNotFoundError(`directory not found: ${path}`);
      if (node.kind !== 'dir') throw new InvalidArgumentError(`path is not a directory: ${path}`);
      return [...nodes.keys()]
        .filter(p => p.startsWith(`${path}/`) && !p.slice(path.length + 1).includes('/'))
        .map(entry);
    }),
    remove: vi.fn(async (path: string) => {
      for (const p of [...nodes.keys()]) {
        if (p === path || p.startsWith(`${path}/`)) nodes.delete(p);
      }
    }),
    exists: (path: string) => nodes.has(path),
  };
}

function makeSessions(tree: Record<string, FakeNode>) {
  const files = makeFakeFiles(tree);
  const run = vi.fn();
  const sandbox = { sandboxId: 'sbx_test', files, commands: { run } } as unknown as Sandbox;
  const network = new E2BNetworkSandboxSession({
    sandbox,
    workingDirectory: '/home/user',
    ownsLifecycle: false,
  });
  // Typed as the upstream contract, the way harness adapters see the session.
  const sessions: Record<string, Experimental_SandboxSession> = {
    network,
    restricted: network.restricted(),
  };
  return { files, run, sessions };
}

const TREE: Record<string, FakeNode> = {
  '/skills': { kind: 'dir' },
  '/skills/pdf': { kind: 'dir' },
  '/skills/pdf/SKILL.md': { kind: 'file', size: 42 },
  '/skills/notes.txt': { kind: 'file', size: 5 },
  '/skills/linked': { kind: 'symlink', target: '/skills/pdf' },
  '/skills/dangling': { kind: 'symlink', target: '/missing' },
};

describe.each(['network', 'restricted'] as const)('%s session filesystem contract', which => {
  it('listDirectory returns one level with symlinks reported as symlink', async () => {
    const { files, sessions } = makeSessions(TREE);
    const entries = await sessions[which].listDirectory({ path: '/skills' });
    expect(entries?.sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: 'dangling', type: 'symlink' },
      { name: 'linked', type: 'symlink' },
      { name: 'notes.txt', type: 'file' },
      { name: 'pdf', type: 'directory' },
    ]);
    expect(files.list).toHaveBeenCalledWith('/skills', { depth: 1 });
  });

  it('listDirectory resolves null for a missing directory and rejects for a file', async () => {
    const { sessions } = makeSessions(TREE);
    await expect(sessions[which].listDirectory({ path: '/nope' })).resolves.toBeNull();
    await expect(
      sessions[which].listDirectory({ path: '/skills/notes.txt' }),
    ).rejects.toBeInstanceOf(InvalidArgumentError);
  });

  it('stat maps files and directories and resolves null when missing', async () => {
    const { sessions } = makeSessions(TREE);
    await expect(sessions[which].stat({ path: '/skills/pdf/SKILL.md' })).resolves.toEqual({
      type: 'file',
      size: 42,
    });
    await expect(sessions[which].stat({ path: '/skills/pdf' })).resolves.toMatchObject({
      type: 'directory',
    });
    await expect(sessions[which].stat({ path: '/nope' })).resolves.toBeNull();
  });

  it('stat follows symlinks and resolves null for a dangling one', async () => {
    const { sessions } = makeSessions({
      ...TREE,
      '/skills/readme': { kind: 'symlink', target: '/skills/pdf/SKILL.md' },
    });
    // The target's size, not the link's.
    await expect(sessions[which].stat({ path: '/skills/readme' })).resolves.toEqual({
      type: 'file',
      size: 42,
    });
    await expect(sessions[which].stat({ path: '/skills/linked' })).resolves.toMatchObject({
      type: 'directory',
    });
    await expect(sessions[which].stat({ path: '/skills/dangling' })).resolves.toBeNull();
  });

  it('deleteFile deletes a file, reports a missing one, and refuses directories', async () => {
    const { files, sessions } = makeSessions(TREE);
    await expect(sessions[which].deleteFile({ path: '/skills/notes.txt' })).resolves.toBe(true);
    expect(files.exists('/skills/notes.txt')).toBe(false);

    await expect(sessions[which].deleteFile({ path: '/skills/notes.txt' })).resolves.toBe(false);

    await expect(sessions[which].deleteFile({ path: '/skills/pdf' })).rejects.toThrow(
      'is a directory',
    );
    expect(files.exists('/skills/pdf/SKILL.md')).toBe(true);
  });

  it('deleteFile removes a symlink to a directory as a link', async () => {
    const { files, sessions } = makeSessions(TREE);
    await expect(sessions[which].deleteFile({ path: '/skills/linked' })).resolves.toBe(true);
    expect(files.exists('/skills/linked')).toBe(false);
    expect(files.exists('/skills/pdf/SKILL.md')).toBe(true);
  });

  it('rejects before calling E2B when the signal is already aborted', async () => {
    const { files, sessions } = makeSessions(TREE);
    const signal = AbortSignal.abort(new Error('cancelled'));
    await expect(sessions[which].stat({ path: '/skills', abortSignal: signal })).rejects.toThrow(
      'cancelled',
    );
    await expect(
      sessions[which].listDirectory({ path: '/skills', abortSignal: signal }),
    ).rejects.toThrow('cancelled');
    await expect(
      sessions[which].deleteFile({ path: '/skills/notes.txt', abortSignal: signal }),
    ).rejects.toThrow('cancelled');
    expect(files.getInfo).not.toHaveBeenCalled();
    expect(files.list).not.toHaveBeenCalled();
  });
});

describe('spawn stdin', () => {
  function stdinHandle() {
    const sent: string[] = [];
    let resolveWait!: (v: { exitCode: number }) => void;
    const handle = {
      pid: 7,
      wait: () => new Promise<{ exitCode: number }>(res => (resolveWait = res)),
      kill: vi.fn(async () => true),
      sendStdin: vi.fn(async (data: Uint8Array) => {
        sent.push(new TextDecoder().decode(data));
      }),
      closeStdin: vi.fn(async () => {
        // EOF lets the fake process exit, like `cat` would.
        resolveWait({ exitCode: 0 });
      }),
    };
    return { handle, sent };
  }

  it('stdin: true starts E2B with stdin open and writes through sendStdin, close sends EOF', async () => {
    const { run, sessions } = makeSessions({});
    const { handle, sent } = stdinHandle();
    run.mockResolvedValueOnce(handle);

    const proc = await sessions.restricted.spawn({ command: 'cat', stdin: true });
    expect(run).toHaveBeenCalledWith('cat', expect.objectContaining({ stdin: true }));

    const writer = proc.stdin.getWriter();
    await writer.write(new TextEncoder().encode('hello '));
    await writer.write(new TextEncoder().encode('world'));
    expect(handle.closeStdin).not.toHaveBeenCalled();
    await writer.close();

    expect(sent).toEqual(['hello ', 'world']);
    expect(handle.closeStdin).toHaveBeenCalledOnce();
    expect(handle.kill).not.toHaveBeenCalled();
    await expect(proc.wait()).resolves.toEqual({ exitCode: 0 });
  });

  it('without stdin, E2B gets no stdin option and the handle has no stdin', async () => {
    const { run, sessions } = makeSessions({});
    const { handle } = stdinHandle();
    run.mockResolvedValueOnce(handle);

    const proc = await sessions.network.spawn({ command: 'sleep 1' });
    expect(run.mock.calls[0][1]).not.toHaveProperty('stdin');
    expect(proc).not.toHaveProperty('stdin');
  });
});
