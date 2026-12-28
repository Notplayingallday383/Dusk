import { test, expect, beforeEach, afterEach } from 'vitest';
import { resolveCommand } from '../src/vendor/just-bash/interpreter/command-resolution';
import { executeUserScript } from '../src/vendor/just-bash/interpreter/subshell-group';
import type { InterpreterContext } from '../src/vendor/just-bash/interpreter/types';
import type { CommandRegistry } from '../src/vendor/just-bash/types';

type SpawnCall = { f: string; command: string; args: string[]; options: Record<string, unknown> };
type File = { bytes: Uint8Array; mode: number };

const encoder = new TextEncoder();
const wasmBytes = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

let calls: SpawnCall[];

// Minimal in-memory filesystem with the IFileSystem methods the resolver and
// executeUserScript call. Files carry an explicit mode so the execute-bit
// check can be exercised.
const makeFs = (files: Record<string, File>) => {
  const dirs = new Set(['/', '/work', '/opt', '/opt/tools', '/bin', '/usr', '/usr/bin']);
  const get = (path: string): File => {
    const file = files[path];
    if (!file) throw new Error('ENOENT: ' + path);
    return file;
  };
  return {
    resolvePath: (base: string, path: string) => (path.startsWith('/') ? path : `${base.replace(/\/$/, '')}/${path}`).replace(/\/\.\//g, '/'),
    exists: async (path: string) => path in files || dirs.has(path),
    stat: async (path: string) => {
      if (dirs.has(path)) return { isFile: false, isDirectory: true, isSymbolicLink: false, mode: 0o755, size: 0, mtime: new Date(0) };
      const file = get(path);
      return { isFile: true, isDirectory: false, isSymbolicLink: false, mode: file.mode, size: file.bytes.length, mtime: new Date(0) };
    },
    readFile: async (path: string) => new TextDecoder().decode(get(path).bytes),
    readFileBuffer: async (path: string) => get(path).bytes,
  };
};

const makeCtx = (fs: ReturnType<typeof makeFs>, cwd: string, env: Record<string, string> = {}) => {
  const commands: CommandRegistry = new Map();
  const state = { cwd, env: new Map(Object.entries({ PATH: '/opt/tools:/usr/bin:/bin', ...env })), options: {}, loopDepth: 0, nextVirtualPid: 1 };
  return { fs, commands, state } as unknown as InterpreterContext & { commands: CommandRegistry };
};

beforeEach(() => {
  calls = [];
  (globalThis as { ipc?: unknown }).ipc = {
    send: (m: SpawnCall) => {
      calls.push(m);
      return { value: { stdout: [...encoder.encode('wasm ran\n')], stderr: [], status: 3 } };
    },
  };
});

afterEach(() => {
  delete (globalThis as { ipc?: unknown }).ipc;
});

test('a ./prog.wasm without an execute bit resolves as a host script', async () => {
  const fs = makeFs({ '/work/prog.wasm': { bytes: wasmBytes, mode: 0o644 } });
  const ctx = makeCtx(fs, '/work');
  const resolved = await resolveCommand(ctx, './prog.wasm');
  expect(resolved).toEqual({ script: true, path: '/work/prog.wasm' });
});

test('a PATH-installed wasm file without an execute bit resolves as a host script', async () => {
  const fs = makeFs({ '/opt/tools/hello': { bytes: wasmBytes, mode: 0o644 } });
  const ctx = makeCtx(fs, '/');
  const resolved = await resolveCommand(ctx, 'hello');
  expect(resolved).toEqual({ script: true, path: '/opt/tools/hello' });
});

test('executeUserScript hands a wasm file to the host spawn path with args and cwd', async () => {
  const fs = makeFs({ '/work/prog.wasm': { bytes: wasmBytes, mode: 0o644 } });
  const ctx = makeCtx(fs, '/work');
  const res = await executeUserScript(ctx, '/work/prog.wasm', ['a', 'b'], '', async () => ({ stdout: '', stderr: '', exitCode: 0 }));
  expect(res.stdout).toBe('wasm ran\n');
  expect(res.exitCode).toBe(3);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({
    f: 'process.spawnSync',
    command: '/work/prog.wasm',
    args: ['a', 'b'],
    options: { cwd: '/work' },
  });
});

test('a non-executable shell script is still Permission denied', async () => {
  const fs = makeFs({ '/work/run.sh': { bytes: encoder.encode('echo should-not-run\n'), mode: 0o644 } });
  const ctx = makeCtx(fs, '/work');
  expect(await resolveCommand(ctx, './run.sh')).toEqual({ error: 'permission_denied', path: '/work/run.sh' });
  expect(calls).toHaveLength(0);
});

test('an executable shell script resolves as a user script, not a host spawn', async () => {
  const fs = makeFs({ '/work/run.sh': { bytes: encoder.encode('echo from-script\n'), mode: 0o755 } });
  const ctx = makeCtx(fs, '/work');
  expect(await resolveCommand(ctx, './run.sh')).toEqual({ script: true, path: '/work/run.sh' });
  expect(calls).toHaveLength(0);
});
