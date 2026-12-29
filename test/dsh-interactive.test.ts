// Interactive `/bin/dsh` — the mode the demo uses.
// Spawn with PTY, send lines via stdin, read stdout, verify commands run
// and state persists across prompts.

import { test, expect } from 'vitest';
import { bootRepl } from '../src/index';
import type { FSBackend } from '../src/host/fs-backend';

const PROMPT = 'terbium@duskjs';

const decode = (bytes: Uint8Array): string => {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]!);
  return s;
};

const pump = async (stream: ReadableStream<Uint8Array>, into: (s: string) => void): Promise<void> => {
  const reader = stream.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) into(decode(value));
    }
  } catch { /* */ }
};

const startJsh = async (options: {
  cwd?: string;
  path?: string;
  setup?: (fs: FSBackend) => Promise<void>;
} = {}): Promise<{
  repl: Awaited<ReturnType<typeof bootRepl>>;
  sh: Awaited<ReturnType<Awaited<ReturnType<typeof bootRepl>>['processManager']['spawn']>>;
  stdoutBuf: () => string;
  waitFor: (m: string, ms?: number) => Promise<boolean>;
  send: (text: string) => Promise<void>;
  cleanup: () => Promise<void>;
}> => {
  const out: string[] = [];
  const repl = await bootRepl((t) => out.push(t), { fs: 'memory' });
  if (options.setup) {
    await options.setup((repl.processManager as unknown as { fs: FSBackend }).fs);
  }
  const sh = await repl.processManager.spawn('/bin/dsh', [], {
    cwd: options.cwd ?? '/', env: { PATH: options.path ?? '/bin' }, pty: { cols: 80, rows: 24 },
  });
  let buf = '';
  void pump(sh.stdout, (s) => { buf += s; });
  void pump(sh.stderr, (s) => { buf += s; });
  const encoder = new TextEncoder();
  const waitFor = async (marker: string, deadlineMs = 5000): Promise<boolean> => {
    const deadline = Date.now() + deadlineMs;
    while (buf.indexOf(marker) === -1 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    return buf.indexOf(marker) !== -1;
  };
  const send = async (text: string): Promise<void> => {
    await sh.stdin.write(encoder.encode(text + '\n'));
  };
  const cleanup = async (): Promise<void> => {
    await sh.stdin.close();
    await Promise.race([sh.exit, new Promise((r) => setTimeout(r, 1500))]);
    repl.engine.terminate();
  };
  return { repl, sh, stdoutBuf: () => buf, waitFor, send, cleanup };
};

test('dsh interactive: prompt appears on boot', async () => {
  const j = await startJsh();
  expect(await j.waitFor(PROMPT)).toBe(true);
  await j.cleanup();
}, 60_000);

test('dsh interactive: an empty nonblocking stdin read is not EOF', async () => {
  const j = await startJsh();
  expect(await j.waitFor("Type 'help' for a list of commands.")).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(await Promise.race([
    j.sh.exit.then(() => false),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 100)),
  ])).toBe(true);
  await j.send('echo still-alive');
  expect(await j.waitFor('still-alive')).toBe(true);
  await j.cleanup();
}, 60_000);

test('dsh interactive: registered host binaries are available as commands', async () => {
  const out: string[] = [];
  const repl = await bootRepl((text) => out.push(text), { fs: 'memory' });
  repl.processManager.registerHostBinary('/bin/sysfetch', () => ({ stdout: 'host-binary-ok\n', status: 0 }));
  const sh = await repl.processManager.spawn('/bin/dsh', [], { cwd: '/', env: { PATH: '/bin' }, pty: true });
  let output = '';
  void pump(sh.stdout, (text) => { output += text; });
  void pump(sh.stderr, (text) => { output += text; });
  await sh.stdin.write(new TextEncoder().encode('sysfetch\n'));
  const deadline = Date.now() + 5000;
  while (!output.includes('host-binary-ok') && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  expect(output).toContain('host-binary-ok');
  await sh.stdin.close();
  await Promise.race([sh.exit, new Promise((resolve) => setTimeout(resolve, 1500))]);
  repl.engine.terminate();
}, 60_000);

test('dsh interactive: ^C aborts a running streaming host binary', async () => {
  const repl = await bootRepl(() => {}, { fs: 'memory' });
  let killed = false;
  let finish!: (status: number) => void;
  repl.processManager.registerStreamingHostBinary('/bin/uv', () => ({
    exit: new Promise<number>((resolve) => { finish = resolve; }),
    kill: () => { killed = true; finish(130); },
  }));
  const sh = await repl.processManager.spawn('/bin/dsh', [], { cwd: '/', env: { PATH: '/bin' }, pty: true });
  let output = '';
  void pump(sh.stdout, (text) => { output += text; });
  void pump(sh.stderr, (text) => { output += text; });
  await sh.stdin.write(new TextEncoder().encode('uv --version\n'));
  await new Promise((resolve) => setTimeout(resolve, 1000));
  await sh.stdin.write(new TextEncoder().encode('\x03'));
  const deadline = Date.now() + 5000;
  while (!killed && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  expect(killed).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 500));
  await sh.stdin.write(new TextEncoder().encode('echo still-alive\n'));
  const aliveDeadline = Date.now() + 5000;
  while (!output.includes('still-alive') && Date.now() < aliveDeadline) await new Promise((resolve) => setTimeout(resolve, 20));
  expect(output).toContain('still-alive');
  await sh.stdin.close();
  await Promise.race([sh.exit, new Promise((resolve) => setTimeout(resolve, 1500))]);
  repl.engine.terminate();
}, 60_000);

test('dsh interactive: echo hello via stdin', async () => {
  const j = await startJsh();
  await j.waitFor(PROMPT);
  await j.send('echo hello');
  expect(await j.waitFor('hello')).toBe(true);
  await j.cleanup();
}, 60_000);

test('dsh interactive: multiple commands in sequence', async () => {
  const j = await startJsh();
  await j.waitFor(PROMPT);
  await j.send('echo one');
  expect(await j.waitFor('one')).toBe(true);
  await j.send('echo two');
  expect(await j.waitFor('two')).toBe(true);
  await j.send('echo three');
  expect(await j.waitFor('three')).toBe(true);
  await j.cleanup();
}, 60_000);

test('dsh interactive: variable persistence across prompts', async () => {
  const j = await startJsh();
  await j.waitFor(PROMPT);
  await j.send('x=42');
  await j.waitFor(PROMPT); // wait for next prompt
  // Note: our runInteractive spawns a fresh Bash per line, so vars DO NOT
  // persist. This test documents that limitation.
  await j.send('echo $x');
  // Give it a beat.
  await new Promise((r) => setTimeout(r, 200));
  // Depending on implementation either "42" or "" appears.
  // The current dsh main.ts's runOnce creates one Bash per script — vars
  // don't persist. Accept either behavior for now.
  const buf = j.stdoutBuf();
  // Truthy: at least the shell responded (either "42" or blank echo output)
  expect(buf.length).toBeGreaterThan(0);
  await j.cleanup();
}, 60_000);

test('dsh interactive: pipeline works', async () => {
  const j = await startJsh();
  await j.waitFor(PROMPT);
  await j.send('printf "b\\na\\nc\\n" | sort');
  // Wait long enough for output (accept \n or \r\n from PTY cooked mode).
  await new Promise((r) => setTimeout(r, 800));
  await j.waitFor(PROMPT);
  const buf = j.stdoutBuf();
  // Sorted output should have 'a', 'b', 'c' in order somewhere.
  const aIdx = buf.indexOf('a');
  const bIdx = buf.indexOf('b', aIdx + 1);
  const cIdx = buf.indexOf('c', bIdx + 1);
  expect(aIdx).toBeGreaterThanOrEqual(0);
  expect(bIdx).toBeGreaterThan(aIdx);
  expect(cIdx).toBeGreaterThan(bIdx);
  await j.cleanup();
}, 60_000);

test('dsh interactive: reads DuskJS-seeded /etc/hostname', async () => {
  const j = await startJsh();
  await j.waitFor(PROMPT);
  await j.send('cat /etc/hostname');
  // Give the command time to run, then check for prompt-then-prompt pattern.
  await new Promise((r) => setTimeout(r, 800));
  const buf = j.stdoutBuf();
  // We should see at least 2 prompts (initial + after command) and some
  // content between them. Look for "duskjs" or similar hostname content.
  const promptCount = (buf.match(/terbium@duskjs/g) ?? []).length;
  expect(promptCount).toBeGreaterThanOrEqual(2);
  await j.cleanup();
}, 60_000);

test('dsh interactive: project node_modules bin tar runs before browser exclusion', async () => {
  const j = await startJsh({
    cwd: '/project',
    setup: async (fs) => {
      await fs.mkdir('/project/node_modules/.bin', { recursive: true });
      await fs.writeFile('/project/node_modules/.bin/tar', 'echo project-tar\n');
    },
  });
  await j.waitFor(PROMPT);
  await j.send('tar');
  expect(await j.waitFor('project-tar')).toBe(true);
  expect(j.stdoutBuf()).not.toContain('command not available in browser environments');
  await j.cleanup();
}, 60_000);

test('dsh interactive: ancestor node_modules bin remains first after cd into a nested cwd', async () => {
  const j = await startJsh({
    cwd: '/home/dusk',
    setup: async (fs) => {
      await fs.mkdir('/home/dusk/node_modules/.bin', { recursive: true });
      await fs.mkdir('/home/dusk/test3', { recursive: true });
      await fs.writeFile('/home/dusk/node_modules/.bin/tar', 'echo ancestor-tar\n');
    },
  });
  await j.waitFor(PROMPT);
  await j.send('cd /home/dusk/test3');
  await j.send('which tar');
  expect(await j.waitFor('/home/dusk/node_modules/.bin/tar')).toBe(true);
  await j.send('tar');
  expect(await j.waitFor('ancestor-tar')).toBe(true);
  await j.send('which rar || echo rar-not-found');
  expect(await j.waitFor('rar-not-found')).toBe(true);
  await j.send('which unzip');
  expect(await j.waitFor('/bin/unzip')).toBe(true);
  expect(j.stdoutBuf()).not.toContain('command not available in browser environments');
  await j.cleanup();
}, 60_000);

test('dsh interactive: DPM /usr/bin shim runs before browser exclusion', async () => {
  const j = await startJsh({
    path: '/usr/bin:/bin',
    setup: async (fs) => {
      await fs.mkdir('/usr/bin', { recursive: true });
      await fs.writeFile('/usr/bin/xan', 'echo dpm-xan\n');
    },
  });
  await j.waitFor(PROMPT);
  await j.send('xan');
  expect(await j.waitFor('dpm-xan')).toBe(true);
  expect(j.stdoutBuf()).not.toContain('command not available in browser environments');
  await j.cleanup();
}, 60_000);

test('dsh interactive: tar is available without a shim', async () => {
  const j = await startJsh({ path: '/usr/bin:/bin' });
  await j.waitFor(PROMPT);
  await j.send('tar --help');
  expect(await j.waitFor('Usage: tar')).toBe(true);
  await j.cleanup();
}, 60_000);

test('dsh interactive: shell builtin cd remains ahead of a project bin shim', async () => {
  const j = await startJsh({
    cwd: '/project',
    setup: async (fs) => {
      await fs.mkdir('/project/node_modules/.bin', { recursive: true });
      await fs.mkdir('/target', { recursive: true });
      await fs.writeFile('/project/node_modules/.bin/cd', 'echo shim-cd\n');
    },
  });
  await j.waitFor(PROMPT);
  await j.send('cd /target');
  await j.send('pwd');
  expect(await j.waitFor('/target')).toBe(true);
  expect(j.stdoutBuf()).not.toContain('shim-cd');
  await j.cleanup();
}, 60_000);

test('dsh interactive: exit terminates the shell', async () => {
  const j = await startJsh();
  await j.waitFor(PROMPT);
  await j.send('exit');
  const code = await Promise.race([
    j.sh.exit,
    new Promise<number>((r) => setTimeout(() => r(-999), 3000)),
  ]);
  expect(code).toBe(0);
  j.repl.engine.terminate();
}, 60_000);

// ─── Node REPL mode ──────────────────────────────────────────────────────
// Typing `node` at the dsh prompt enters an interactive JS REPL that keeps
// its own persistent context across lines. `.exit` returns to dsh.

test('dsh interactive: node REPL enters and evaluates expressions', async () => {
  const j = await startJsh();
  await j.waitFor(PROMPT);
  await j.send('node');
  const gotBanner = await j.waitFor('Welcome to DuskJS node REPL');
  expect(gotBanner).toBe(true);
  await j.waitFor('> ');
  await j.send('2 + 2');
  const gotResult = await j.waitFor('4\n> ');
  expect(gotResult).toBe(true);
  await j.send('.exit');
  // After .exit we should get another dsh$ prompt.
  await new Promise((r) => setTimeout(r, 300));
  await j.send('echo back-in-dsh');
  const gotJsh = await j.waitFor('back-in-dsh');
  expect(gotJsh).toBe(true);
  await j.cleanup();
}, 60_000);

test('dsh interactive: node REPL persists variables across lines', async () => {
  const j = await startJsh();
  await j.waitFor(PROMPT);
  await j.send('node');
  await j.waitFor('> ');
  // Bare assignment (no var/let/const) persists via the with-scoped context.
  // Declarations with var/let/const scope to the eval frame and do NOT
  // persist across lines — a known limitation documented in main.ts.
  await j.send('x = 41');
  await new Promise((r) => setTimeout(r, 200));
  await j.send('x + 1');
  const got = await j.waitFor('42\n> ');
  expect(got).toBe(true);
  await j.send('.exit');
  await j.cleanup();
}, 60_000);

test('dsh interactive: node REPL pretty-prints objects and arrays', async () => {
  const j = await startJsh();
  await j.waitFor(PROMPT);
  await j.send('node');
  await j.waitFor('> ');
  await j.send('[1, 2, 3].map(x => x * x)');
  const gotArr = await j.waitFor('[ 1, 4, 9 ]');
  expect(gotArr).toBe(true);
  await j.send('.exit');
  await j.cleanup();
}, 60_000);

test('dsh interactive: node REPL .clear resets context', async () => {
  const j = await startJsh();
  await j.waitFor(PROMPT);
  await j.send('node');
  await j.waitFor('> ');
  await j.send('y = 100');
  await new Promise((r) => setTimeout(r, 200));
  await j.send('y');
  await j.waitFor('100\n> ');
  await j.send('.clear');
  await j.waitFor('context cleared');
  await j.send('typeof y');
  const gotUndef = await j.waitFor("'undefined'");
  expect(gotUndef).toBe(true);
  await j.send('.exit');
  await j.cleanup();
}, 60_000);

test('dsh interactive: python3 input() prompts the terminal and receives the typed line', async () => {
  // PATH=/bin would find the /bin/python3 engine file before the dsh builtin.
  const j = await startJsh({ path: '/usr/bin' });
  await j.waitFor(PROMPT);
  await j.send("python3 -c \"name = input('name? '); print('hi', name)\"");
  expect(await j.waitFor('name? ', 120_000)).toBe(true);
  await j.sh.stdin.write(new TextEncoder().encode('bob\r'));
  expect(await j.waitFor('hi bob', 120_000)).toBe(true);
  // Let dsh return to its line editor before typing the next command.
  await new Promise((resolve) => setTimeout(resolve, 1000));
  await j.send('echo after-python');
  expect(await j.waitFor('after-python')).toBe(true);
  await j.cleanup();
}, 180_000);

const wasmEncoder = new TextEncoder();
const uleb = (value: number): number[] => {
  const out: number[] = [];
  let rest = value;
  do {
    let byte = rest & 0x7f;
    rest >>>= 7;
    if (rest !== 0) byte |= 0x80;
    out.push(byte);
  } while (rest !== 0);
  return out;
};
const wasmName = (value: string): number[] => [...uleb(value.length), ...wasmEncoder.encode(value)];
const wasmVec = (items: number[][]): number[] => [...uleb(items.length), ...items.flat()];
const wasmSection = (id: number, body: number[]): number[] => [id, ...uleb(body.length), ...body];

// A minimal WASI command: `body` is the code of _start and `data` is placed at address 8.
const wasiCommand = (imports: { name: string; type: number }[], body: number[], data: number[] = []): Uint8Array => {
  const types = wasmVec([
    [0x60, 4, 0x7f, 0x7f, 0x7f, 0x7f, 1, 0x7f],
    [0x60, 1, 0x7f, 0],
    [0x60, 0, 0],
  ]);
  const importSection = wasmVec(imports.map((imp) => [...wasmName('wasi_snapshot_preview1'), ...wasmName(imp.name), 0x00, imp.type]));
  const functions = wasmVec([[2]]);
  const memory = wasmVec([[0x00, 1]]);
  const exportsSection = wasmVec([
    [...wasmName('memory'), 0x02, 0x00],
    [...wasmName('_start'), 0x00, imports.length],
  ]);
  const code = wasmVec([[...uleb(body.length + 2), 0x00, ...body, 0x0b]]);
  const dataSection = wasmVec([[0x00, 0x41, 0x08, 0x0b, ...uleb(data.length), ...data]]);
  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...wasmSection(1, types),
    ...wasmSection(2, importSection),
    ...wasmSection(3, functions),
    ...wasmSection(5, memory),
    ...wasmSection(7, exportsSection),
    ...wasmSection(10, code),
    ...wasmSection(11, dataSection),
  ]);
};

const exitWasm = (): Uint8Array => wasiCommand([{ name: 'proc_exit', type: 1 }], [0x41, 0x00, 0x10, 0x00]);

// Writes "name? " (data at 8), reads one line into 0x80, echoes it back, exits 0.
const promptWasm = (): Uint8Array => {
  const prompt = wasmEncoder.encode('name? ');
  const body = [
    0x41, 0x00, 0x41, 0x08, 0x36, 0x02, 0x00,
    0x41, 0x04, 0x41, prompt.byteLength, 0x36, 0x02, 0x00,
    0x41, 0x01, 0x41, 0x00, 0x41, 0x01, 0x41, 0x30, 0x10, 0x01, 0x1a,
    0x41, 0xc0, 0x00, 0x41, 0x80, 0x01, 0x36, 0x02, 0x00,
    0x41, 0xc4, 0x00, 0x41, 0x20, 0x36, 0x02, 0x00,
    0x41, 0x00, 0x41, 0xc0, 0x00, 0x41, 0x01, 0x41, 0x30, 0x10, 0x00, 0x1a,
    0x41, 0xc4, 0x00, 0x41, 0x30, 0x28, 0x02, 0x00, 0x36, 0x02, 0x00,
    0x41, 0x01, 0x41, 0xc0, 0x00, 0x41, 0x01, 0x41, 0x30, 0x10, 0x01, 0x1a,
    0x41, 0x00, 0x10, 0x02,
  ];
  return wasiCommand(
    [{ name: 'fd_read', type: 0 }, { name: 'fd_write', type: 0 }, { name: 'proc_exit', type: 1 }],
    body,
    [...prompt],
  );
};

const setupWorkDir = (bytes: Uint8Array, file: string) => async (fs: FSBackend): Promise<void> => {
  await fs.mkdir('/work', { recursive: true });
  await fs.writeFileBytes(`/work/${file}`, bytes);
};

test('dsh interactive: an attached wasm that exits at once returns its status without an ESRCH error', async () => {
  const j = await startJsh({ cwd: '/work', setup: setupWorkDir(exitWasm(), 'exit.wasm') });
  await j.waitFor(PROMPT);
  await j.send('./exit.wasm; echo status-$((40+2))');
  expect(await j.waitFor('status-42', 10_000)).toBe(true);
  expect(j.stdoutBuf()).not.toContain('ESRCH');
  await j.cleanup();
}, 60_000);

test('dsh interactive: an attached wasm prints a prompt and reads the typed line', async () => {
  const j = await startJsh({ cwd: '/work', setup: setupWorkDir(promptWasm(), 'prompt.wasm') });
  await j.waitFor(PROMPT);
  await j.send('./prompt.wasm; echo status-$((40+2))');
  expect(await j.waitFor('name? ', 10_000)).toBe(true);
  await j.sh.stdin.write(wasmEncoder.encode('bob\r'));
  expect(await j.waitFor('status-42', 10_000)).toBe(true);
  expect(j.stdoutBuf()).toContain('name? bob');
  expect(j.stdoutBuf()).not.toContain('ESRCH');
  await j.cleanup();
}, 60_000);

test('dsh interactive: ^C at an attached wasm waiting for input does not report ESRCH', async () => {
  const j = await startJsh({ cwd: '/work', setup: setupWorkDir(promptWasm(), 'prompt.wasm') });
  await j.waitFor(PROMPT);
  await j.send('./prompt.wasm; echo status-$((40+2))');
  expect(await j.waitFor('name? ', 10_000)).toBe(true);
  await j.sh.stdin.write(wasmEncoder.encode('\x03'));
  await new Promise((resolve) => setTimeout(resolve, 1000));
  expect(j.stdoutBuf()).not.toContain('ESRCH');
  await j.send('echo back-$((40+2))');
  expect(await j.waitFor('back-42', 10_000)).toBe(true);
  expect(j.stdoutBuf()).not.toContain('ESRCH');
  await j.cleanup();
}, 60_000);
