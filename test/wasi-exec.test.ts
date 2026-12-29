import { test, expect } from 'vitest';
import { ProcessManager } from '../src/host/process-manager';
import { createMemoryBackend } from '../src/host/fs-backend';
import { createWasiStreamingBinary } from '../src/host/wasi-runner';

const encoder = new TextEncoder();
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
const name = (value: string): number[] => [...uleb(value.length), ...encoder.encode(value)];
const vec = (items: number[][]): number[] => [...uleb(items.length), ...items.flat()];
const section = (id: number, body: number[]): number[] => [id, ...uleb(body.length), ...body];

// Builds a minimal WASI command. `imports` lists preview1 functions by type index
// (type 0 is (i32 i32 i32 i32) -> i32, type 1 is (i32) -> ()). `body` is the
// code of _start, and `data` is written at address 8.
const wasiCommand = (imports: { name: string; type: number }[], body: number[], data: number[] = []): Uint8Array => {
  const types = vec([
    [0x60, 4, 0x7f, 0x7f, 0x7f, 0x7f, 1, 0x7f],
    [0x60, 1, 0x7f, 0],
    [0x60, 0, 0],
  ]);
  const importSection = vec(imports.map((imp) => [...name('wasi_snapshot_preview1'), ...name(imp.name), 0x00, imp.type]));
  const functions = vec([[2]]);
  const memory = vec([[0x00, 1]]);
  const exportsSection = vec([
    [...name('memory'), 0x02, 0x00],
    [...name('_start'), 0x00, imports.length],
  ]);
  const code = vec([[...uleb(body.length + 2), 0x00, ...body, 0x0b]]);
  const dataSection = vec([[0x00, 0x41, 0x08, 0x0b, ...uleb(data.length), ...data]]);
  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...section(1, types),
    ...section(2, importSection),
    ...section(3, functions),
    ...section(5, memory),
    ...section(7, exportsSection),
    ...section(10, code),
    ...section(11, dataSection),
  ]);
};

// Writes "hello from wasi\n" to stdout via fd_write, then exits with proc_exit(3).
const helloWasi = (): Uint8Array => {
  const message = encoder.encode('hello from wasi\n');
  const body = [
    0x41, 0x00, 0x41, 0x08, 0x36, 0x02, 0x00, // iovec.buf = 8
    0x41, 0x04, 0x41, message.byteLength, 0x36, 0x02, 0x00, // iovec.len
    0x41, 0x01, 0x41, 0x00, 0x41, 0x01, 0x41, 0x04, 0x10, 0x00, 0x1a, // fd_write(1, 0, 1, 4); drop
    0x41, 0x03, 0x10, 0x01, // proc_exit(3)
  ];
  return wasiCommand(
    [{ name: 'fd_write', type: 0 }, { name: 'proc_exit', type: 1 }],
    body,
    [...message],
  );
};

// Reads up to 32 bytes from stdin with fd_read, then writes what it read to stdout.
const echoWasi = (): Uint8Array => {
  const body = [
    0x41, 0x00, 0x41, 0x08, 0x36, 0x02, 0x00, // iovec.buf = 8
    0x41, 0x04, 0x41, 0x20, 0x36, 0x02, 0x00, // iovec.len = 32
    0x41, 0x00, 0x41, 0x00, 0x41, 0x01, 0x41, 0x10, 0x10, 0x00, 0x1a, // fd_read(0, 0, 1, 16); drop
    0x41, 0x04, 0x41, 0x10, 0x28, 0x02, 0x00, 0x36, 0x02, 0x00, // iovec.len = nread
    0x41, 0x01, 0x41, 0x00, 0x41, 0x01, 0x41, 0x14, 0x10, 0x01, 0x1a, // fd_write(1, 0, 1, 20); drop
    0x41, 0x00, 0x10, 0x02, // proc_exit(0)
  ];
  return wasiCommand(
    [{ name: 'fd_read', type: 0 }, { name: 'fd_write', type: 0 }, { name: 'proc_exit', type: 1 }],
    body,
  );
};

// Copies the 24-byte fdstat of stdin and stdout to stdout: callers can check
// that wasi-libc's isatty sees character devices without seek/tell rights,
// which is what keeps stdout line buffered instead of fully buffered.
const fdstatWasi = (): Uint8Array => {
  const body = [
    // fd_fdstat_get(0, 0); drop (type 0 has four i32 params, so two are unused)
    0x41, 0x00, 0x41, 0x00, 0x41, 0x00, 0x41, 0x00, 0x10, 0x00, 0x1a,
    // fd_fdstat_get(1, 24); drop
    0x41, 0x01, 0x41, 0x18, 0x41, 0x00, 0x41, 0x00, 0x10, 0x00, 0x1a,
    0x41, 0x30, 0x41, 0x00, 0x36, 0x02, 0x00, // iovec.buf = 0
    0x41, 0x34, 0x41, 0x30, 0x36, 0x02, 0x00, // iovec.len = 48
    0x41, 0x01, 0x41, 0x30, 0x41, 0x01, 0x41, 0x38, 0x10, 0x01, 0x1a, // fd_write(1, 0x30, 1, 0x38); drop
    0x41, 0x00, 0x10, 0x02, // proc_exit(0)
  ];
  return wasiCommand(
    [{ name: 'fd_fdstat_get', type: 0 }, { name: 'fd_write', type: 0 }, { name: 'proc_exit', type: 1 }],
    body,
  );
};

const collect = async (stream: ReadableStream<Uint8Array>): Promise<string> => {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
  let at = 0;
  for (const chunk of chunks) { out.set(chunk, at); at += chunk.byteLength; }
  return new TextDecoder().decode(out);
};

test('ProcessManager runs a ./file.wasm WASI command and returns its exit code', async () => {
  const backend = createMemoryBackend();
  await backend.writeFileBytes('/prog.wasm', helloWasi());
  const pm = new ProcessManager(backend);
  const proc = await pm.spawn('./prog.wasm', [], { cwd: '/' });
  const [stdout, code] = await Promise.all([collect(proc.stdout), proc.exit]);
  expect(stdout).toBe('hello from wasi\n');
  expect(code).toBe(3);
}, 60_000);

test('ProcessManager resolves a PATH-installed WASI command', async () => {
  const backend = createMemoryBackend();
  await backend.mkdir('/usr/local/bin', { recursive: true });
  await backend.writeFileBytes('/usr/local/bin/hello', helloWasi());
  const pm = new ProcessManager(backend);
  const proc = await pm.spawn('hello', [], { cwd: '/', env: { PATH: '/usr/local/bin' } });
  const [stdout, code] = await Promise.all([collect(proc.stdout), proc.exit]);
  expect(stdout).toBe('hello from wasi\n');
  expect(code).toBe(3);
}, 60_000);

test('ProcessManager feeds process stdin into a WASI command', async () => {
  const backend = createMemoryBackend();
  await backend.writeFileBytes('/echo.wasm', echoWasi());
  const pm = new ProcessManager(backend);
  const proc = await pm.spawn('./echo.wasm', [], { cwd: '/', stdin: 'ping' });
  const [stdout, code] = await Promise.all([collect(proc.stdout), proc.exit]);
  expect(stdout).toBe('ping');
  expect(code).toBe(0);
}, 60_000);

test('a WASI command on a terminal reads fd 0 one edited line at a time', async () => {
  const out: string[] = [];
  const lines: (string | null)[] = ['ping'];
  const binary = createWasiStreamingBinary({ name: './echo.wasm', wasm: echoWasi(), fs: createMemoryBackend() });
  const proc = await binary({
    args: [], cwd: '/', env: {},
    stdin: new ReadableStream<Uint8Array>(),
    stdout: async (chunk) => { out.push(new TextDecoder().decode(chunk)); },
    stderr: async () => {},
    tty: true,
    readLine: async () => lines.shift() ?? null,
  });
  expect(await proc.exit).toBe(0);
  expect(out.join('')).toBe('ping\n');
});

test('a WASI command on a terminal sees end of input as zero bytes', async () => {
  const out: string[] = [];
  const binary = createWasiStreamingBinary({ name: './echo.wasm', wasm: echoWasi(), fs: createMemoryBackend() });
  const proc = await binary({
    args: [], cwd: '/', env: {},
    stdin: new ReadableStream<Uint8Array>(),
    stdout: async (chunk) => { out.push(new TextDecoder().decode(chunk)); },
    stderr: async () => {},
    tty: true,
    readLine: async () => null,
  });
  expect(await proc.exit).toBe(0);
  expect(out.join('')).toBe('');
});

test('ProcessManager gives a terminal WASI command echoed line input', async () => {
  const backend = createMemoryBackend();
  await backend.writeFileBytes('/echo.wasm', echoWasi());
  const pm = new ProcessManager(backend);
  const proc = await pm.spawn('./echo.wasm', [], { cwd: '/', tty: true });
  await proc.stdin.write(encoder.encode('ping\r'));
  const [stdout, code] = await Promise.all([collect(proc.stdout), proc.exit]);
  expect(stdout).toBe('ping\r\nping\n');
  expect(code).toBe(0);
}, 60_000);

test('WASI stdin/stdout look like terminals to wasi-libc (character devices without seek/tell rights)', async () => {
  const backend = createMemoryBackend();
  await backend.writeFileBytes('/stat.wasm', fdstatWasi());
  const pm = new ProcessManager(backend);
  const proc = await pm.spawn('./stat.wasm', [], { cwd: '/' });
  const [stdout, code] = await Promise.all([collect(proc.stdout), proc.exit]);
  expect(code).toBe(0);
  const bytes = encoder.encode(stdout);
  expect(bytes).toHaveLength(48);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // struct fdstat: u8 filetype, u16 flags @2, u64 rights_base @8, u64 inheriting @16
  expect(view.getUint8(0)).toBe(2); // CHARACTER_DEVICE
  expect(view.getBigUint64(8, true)).toBe(1n << 1n); // FD_READ, no FD_SEEK/FD_TELL
  expect(view.getBigUint64(16, true)).toBe(0n);
  expect(view.getUint8(24)).toBe(2); // CHARACTER_DEVICE
  expect(view.getBigUint64(32, true)).toBe(1n << 6n); // FD_WRITE, no FD_SEEK/FD_TELL
  expect(view.getBigUint64(40, true)).toBe(0n);
});

test('ProcessManager stops a terminal WASI command blocked on input when interrupted', async () => {
  const backend = createMemoryBackend();
  await backend.writeFileBytes('/echo.wasm', echoWasi());
  const pm = new ProcessManager(backend);
  const proc = await pm.spawn('./echo.wasm', [], { cwd: '/', tty: true });
  pm._deliverSignal(proc.pid, 'SIGINT');
  expect(await proc.exit).toBe(137);
}, 60_000);

test('ProcessManager reports a WASM module without _start as not a WASI command', async () => {
  const backend = createMemoryBackend();
  await backend.writeFileBytes('/empty.wasm', new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));
  const pm = new ProcessManager(backend);
  const proc = await pm.spawn('./empty.wasm', [], { cwd: '/' });
  const [stderr, code] = await Promise.all([collect(proc.stderr), proc.exit]);
  expect(stderr).toContain('./empty.wasm: not a WASI command (no _start export)');
  expect(code).toBe(1);
}, 60_000);

test('ProcessManager refuses native ELF binaries with exit 126', async () => {
  const backend = createMemoryBackend();
  await backend.writeFileBytes('/native', new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]));
  const pm = new ProcessManager(backend);
  const proc = await pm.spawn('./native', [], { cwd: '/' });
  const [stderr, code] = await Promise.all([collect(proc.stderr), proc.exit]);
  expect(stderr).toBe('./native: cannot execute binary file: Exec format error\n');
  expect(code).toBe(126);
}, 60_000);

test('ProcessManager runs an extensionless shell script through dsh', async () => {
  const backend = createMemoryBackend();
  await backend.writeFileBytes('/run', encoder.encode('echo from-script\n'));
  const pm = new ProcessManager(backend);
  const proc = await pm.spawn('./run', [], { cwd: '/' });
  const [stdout, code] = await Promise.all([collect(proc.stdout), proc.exit]);
  expect(stdout).toContain('from-script');
  expect(code).toBe(0);
}, 60_000);
