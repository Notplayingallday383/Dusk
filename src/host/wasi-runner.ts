import type { FSBackend, FSStat } from './fs-backend';
import type { StreamingHostBinary, StreamingHostBinaryContext } from './process-manager';
import { resolveExecPath } from './exec-format';

// WASI preview1 command host. Runs in the host context against the Dusk
// filesystem. Imports are wrapped with WebAssembly JSPI so host calls that
// await (stdin reads, FS access, stream writes) can suspend the guest.

const WASI_MODULE = 'wasi_snapshot_preview1';
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const ERRNO = {
  SUCCESS: 0, BADF: 8, EXIST: 20, INVAL: 28, IO: 29, ISDIR: 31, NOENT: 44,
  NOSYS: 52, NOTDIR: 54, NOTEMPTY: 55, SPIPE: 70,
} as const;
const FILETYPE = { UNKNOWN: 0, CHARACTER_DEVICE: 2, DIRECTORY: 3, REGULAR_FILE: 4 } as const;
const OFLAG_CREAT = 0x1;
const OFLAG_DIRECTORY = 0x2;
const OFLAG_EXCL = 0x4;
const OFLAG_TRUNC = 0x8;
const FDFLAG_APPEND = 0x1;
const WHENCE_SET = 0;
const WHENCE_CUR = 1;
const ALL_RIGHTS = 0xffffffffffffffffn;
const RIGHT_FD_READ = 1n << 1n;
const RIGHT_FD_WRITE = 1n << 6n;
const PREOPEN_ROOT = 3;
const PREOPEN_CWD = 4;
const EXIT_KILLED = 137;

export class WasiExit extends Error {
  constructor(readonly code: number) {
    super(`exit ${code}`);
  }
}

export interface WasiCommand {
  /** Program name as typed; becomes argv[0]. */
  name: string;
  wasm: Uint8Array;
  fs: FSBackend;
}

type FdEntry =
  | { kind: 'stdin' }
  | { kind: 'stdout' }
  | { kind: 'stderr' }
  | { kind: 'dir'; path: string; preopen?: string }
  | { kind: 'file'; path: string; buf: Uint8Array; size: number; pos: number; append: boolean; dirty: boolean };

interface RunState {
  killed: boolean;
}

type Suspending = new (fn: (...args: never[]) => Promise<unknown>) => object;
type JspiGlobals = { Suspending?: Suspending; promising?: (fn: unknown) => (...args: never[]) => Promise<unknown> };

const errnoOf = (error: unknown): number => {
  switch ((error as { code?: string } | null)?.code) {
    case 'ENOENT': return ERRNO.NOENT;
    case 'EEXIST': return ERRNO.EXIST;
    case 'EISDIR': return ERRNO.ISDIR;
    case 'ENOTDIR': return ERRNO.NOTDIR;
    case 'ENOTEMPTY': return ERRNO.NOTEMPTY;
    default: return ERRNO.IO;
  }
};

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const concat = (chunks: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
  let at = 0;
  for (const chunk of chunks) { out.set(chunk, at); at += chunk.byteLength; }
  return out;
};

const runWasiCommand = async (
  command: WasiCommand,
  ctx: StreamingHostBinaryContext,
  stdin: ReadableStreamDefaultReader<Uint8Array> | undefined,
  state: RunState,
): Promise<number> => {
  const report = (message: string) => ctx.stderr(encoder.encode(`${command.name}: ${message}\n`));
  const jspi = WebAssembly as unknown as JspiGlobals;
  if (!jspi.Suspending || !jspi.promising) {
    await report('WebAssembly JSPI is required to run WASI commands in this browser');
    return 126;
  }

  let module: WebAssembly.Module;
  try {
    module = new WebAssembly.Module(command.wasm.slice());
  } catch (error) {
    await report(messageOf(error));
    return 1;
  }
  const imports = WebAssembly.Module.imports(module);
  for (const imp of imports) {
    if (imp.module !== WASI_MODULE || imp.kind !== 'function') {
      await report(`unsupported import ${imp.module}.${imp.name}`);
      return 1;
    }
  }
  if (!WebAssembly.Module.exports(module).some((exp) => exp.name === '_start' && exp.kind === 'function')) {
    await report('not a WASI command (no _start export)');
    return 1;
  }

  const cwd = ctx.cwd;
  const fs = command.fs;
  const argv = [command.name, ...ctx.args];
  const envEntries = Object.entries(ctx.env).map(([key, value]) => `${key}=${value}`);
  const fds = new Map<number, FdEntry>([
    [0, { kind: 'stdin' }],
    [1, { kind: 'stdout' }],
    [2, { kind: 'stderr' }],
    [PREOPEN_ROOT, { kind: 'dir', path: '/', preopen: '/' }],
    [PREOPEN_CWD, { kind: 'dir', path: cwd, preopen: '.' }],
  ]);
  let nextFd = 5;
  let memory: WebAssembly.Memory | undefined;
  const view = (): DataView => new DataView(memory!.buffer);
  const bytesAt = (ptr: number, len: number): Uint8Array => new Uint8Array(memory!.buffer, ptr, len);
  const readString = (ptr: number, len: number): string => decoder.decode(bytesAt(ptr, len).slice());
  const put8 = (ptr: number, value: number): void => view().setUint8(ptr, value);
  const put32 = (ptr: number, value: number): void => view().setUint32(ptr, value, true);
  const put64 = (ptr: number, value: bigint): void => view().setBigUint64(ptr, value, true);
  const get32 = (ptr: number): number => view().getUint32(ptr, true);
  const readIovs = (iovs: number, count: number): Uint8Array[] => {
    const out: Uint8Array[] = [];
    for (let i = 0; i < count; i++) out.push(bytesAt(get32(iovs + i * 8), get32(iovs + i * 8 + 4)).slice());
    return out;
  };
  const resolveGuest = (ptr: number, len: number): string => resolveExecPath(cwd, readString(ptr, len));

  const writeFilestat = (ptr: number, filetype: number, size: number): void => {
    bytesAt(ptr, 64).fill(0);
    put8(ptr + 16, filetype);
    put64(ptr + 24, 1n);
    put64(ptr + 32, BigInt(size));
  };
  const statType = (st: FSStat): number => (st.isDirectory ? FILETYPE.DIRECTORY : FILETYPE.REGULAR_FILE);

  const writeAt = (entry: Extract<FdEntry, { kind: 'file' }>, data: Uint8Array, pos: number): void => {
    const end = pos + data.byteLength;
    if (end > entry.buf.byteLength) {
      const next = new Uint8Array(Math.max(end, entry.buf.byteLength * 2));
      next.set(entry.buf.subarray(0, entry.size));
      entry.buf = next;
    }
    entry.buf.set(data, pos);
    entry.size = Math.max(entry.size, end);
    entry.dirty = true;
  };
  const flushFile = async (entry: Extract<FdEntry, { kind: 'file' }>): Promise<void> => {
    if (!entry.dirty) return;
    await fs.writeFileBytes(entry.path, entry.buf.slice(0, entry.size));
    entry.dirty = false;
  };
  const flushAll = async (): Promise<void> => {
    for (const entry of fds.values()) {
      if (entry.kind === 'file') await flushFile(entry).catch(() => {});
    }
  };

  // A terminal delivers one edited line at a time, newline included, so
  // scanf and getchar see what the user typed. Piped stdin is passed through as bytes.
  const nextStdinChunk = async (): Promise<Uint8Array | undefined> => {
    if (ctx.tty) {
      const line = await ctx.readLine();
      return line === null ? undefined : encoder.encode(`${line}\n`);
    }
    const { value, done } = await stdin!.read();
    return done || !value ? undefined : value;
  };
  let stdinPending: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
  const readStdin = async (max: number): Promise<Uint8Array> => {
    while (stdinPending.byteLength === 0) {
      const chunk = await nextStdinChunk();
      if (!chunk) return new Uint8Array(0);
      stdinPending = chunk;
    }
    const chunk = stdinPending.subarray(0, max);
    stdinPending = stdinPending.subarray(chunk.byteLength);
    return chunk;
  };

  const impls: Record<string, (...args: never[]) => Promise<number>> = {
    args_sizes_get: async (argc: number, bufSize: number) => {
      put32(argc, argv.length);
      put32(bufSize, argv.reduce((sum, arg) => sum + encoder.encode(arg).byteLength + 1, 0));
      return ERRNO.SUCCESS;
    },
    args_get: async (argvPtr: number, bufPtr: number) => {
      writeStrings(argv, argvPtr, bufPtr);
      return ERRNO.SUCCESS;
    },
    environ_sizes_get: async (countPtr: number, bufSize: number) => {
      put32(countPtr, envEntries.length);
      put32(bufSize, envEntries.reduce((sum, entry) => sum + encoder.encode(entry).byteLength + 1, 0));
      return ERRNO.SUCCESS;
    },
    environ_get: async (envPtr: number, bufPtr: number) => {
      writeStrings(envEntries, envPtr, bufPtr);
      return ERRNO.SUCCESS;
    },
    clock_res_get: async (_id: number, out: number) => {
      put64(out, 1_000_000n);
      return ERRNO.SUCCESS;
    },
    clock_time_get: async (id: number, _precision: bigint, out: number) => {
      const nanos = id === 0 ? BigInt(Date.now()) * 1_000_000n : BigInt(Math.floor(performance.now() * 1_000_000));
      put64(out, nanos);
      return ERRNO.SUCCESS;
    },
    random_get: async (buf: number, len: number) => {
      const target = bytesAt(buf, len);
      for (let at = 0; at < len; at += 65536) crypto.getRandomValues(target.subarray(at, Math.min(len, at + 65536)));
      return ERRNO.SUCCESS;
    },
    sched_yield: async () => ERRNO.SUCCESS,
    proc_exit: async (code: number) => { throw new WasiExit(code); },
    fd_write: async (fd: number, iovs: number, iovsLen: number, nwritten: number) => {
      const entry = fds.get(fd);
      if (!entry) return ERRNO.BADF;
      if (entry.kind === 'dir') return ERRNO.ISDIR;
      if (entry.kind === 'stdin') return ERRNO.BADF;
      const data = concat(readIovs(iovs, iovsLen));
      if (entry.kind === 'stdout' && data.byteLength > 0) await ctx.stdout(data);
      else if (entry.kind === 'stderr' && data.byteLength > 0) await ctx.stderr(data);
      else if (entry.kind === 'file') {
        const pos = entry.append ? entry.size : entry.pos;
        writeAt(entry, data, pos);
        entry.pos = pos + data.byteLength;
      }
      put32(nwritten, data.byteLength);
      return ERRNO.SUCCESS;
    },
    fd_read: async (fd: number, iovs: number, iovsLen: number, nread: number) => {
      const entry = fds.get(fd);
      if (!entry) return ERRNO.BADF;
      if (entry.kind === 'dir') return ERRNO.ISDIR;
      if (entry.kind === 'stdout' || entry.kind === 'stderr') return ERRNO.BADF;
      let total = 0;
      for (let i = 0; i < iovsLen; i++) {
        const ptr = get32(iovs + i * 8);
        const len = get32(iovs + i * 8 + 4);
        if (len === 0) continue;
        let chunk: Uint8Array;
        if (entry.kind === 'stdin') {
          chunk = await readStdin(len);
        } else {
          chunk = entry.buf.subarray(entry.pos, Math.min(entry.size, entry.pos + len));
          entry.pos += chunk.byteLength;
        }
        bytesAt(ptr, chunk.byteLength).set(chunk);
        total += chunk.byteLength;
        if (chunk.byteLength < len) break;
      }
      put32(nread, total);
      return ERRNO.SUCCESS;
    },
    fd_close: async (fd: number) => {
      const entry = fds.get(fd);
      if (!entry) return ERRNO.BADF;
      if (entry.kind === 'stdin' || entry.kind === 'stdout' || entry.kind === 'stderr') return ERRNO.SUCCESS;
      if (entry.kind === 'file') await flushFile(entry);
      fds.delete(fd);
      return ERRNO.SUCCESS;
    },
    fd_sync: async (fd: number) => {
      const entry = fds.get(fd);
      if (entry?.kind === 'file') await flushFile(entry);
      return entry ? ERRNO.SUCCESS : ERRNO.BADF;
    },
    fd_datasync: async (fd: number) => impls['fd_sync']!(fd as never),
    fd_seek: async (fd: number, offset: bigint, whence: number, out: number) => {
      const entry = fds.get(fd);
      if (!entry) return ERRNO.BADF;
      if (entry.kind !== 'file') return ERRNO.SPIPE;
      const base = whence === WHENCE_SET ? 0 : whence === WHENCE_CUR ? entry.pos : entry.size;
      const next = base + Number(offset);
      if (next < 0) return ERRNO.INVAL;
      entry.pos = next;
      put64(out, BigInt(next));
      return ERRNO.SUCCESS;
    },
    fd_tell: async (fd: number, out: number) => {
      const entry = fds.get(fd);
      if (!entry) return ERRNO.BADF;
      if (entry.kind !== 'file') return ERRNO.SPIPE;
      put64(out, BigInt(entry.pos));
      return ERRNO.SUCCESS;
    },
    fd_fdstat_get: async (fd: number, out: number) => {
      const entry = fds.get(fd);
      if (!entry) return ERRNO.BADF;
      bytesAt(out, 24).fill(0);
      const filetype = entry.kind === 'dir' ? FILETYPE.DIRECTORY
        : entry.kind === 'file' ? FILETYPE.REGULAR_FILE : FILETYPE.CHARACTER_DEVICE;
      put8(out, filetype);
      view().setUint16(out + 2, entry.kind === 'file' && entry.append ? FDFLAG_APPEND : 0, true);
      // wasi-libc's isatty only accepts a character device without seek/tell
      // rights. Without that, stdout is fully buffered and prompts without a
      // newline stay hidden until the program exits.
      const stdioRights = entry.kind === 'stdin' ? RIGHT_FD_READ
        : entry.kind === 'stdout' || entry.kind === 'stderr' ? RIGHT_FD_WRITE : ALL_RIGHTS;
      const inheriting = entry.kind === 'file' || entry.kind === 'dir' ? ALL_RIGHTS : 0n;
      put64(out + 8, stdioRights);
      put64(out + 16, inheriting);
      return ERRNO.SUCCESS;
    },
    fd_fdstat_set_flags: async (fd: number) => (fds.has(fd) ? ERRNO.SUCCESS : ERRNO.BADF),
    fd_filestat_get: async (fd: number, out: number) => {
      const entry = fds.get(fd);
      if (!entry) return ERRNO.BADF;
      if (entry.kind === 'file') writeFilestat(out, FILETYPE.REGULAR_FILE, entry.size);
      else if (entry.kind === 'dir') writeFilestat(out, FILETYPE.DIRECTORY, 0);
      else writeFilestat(out, FILETYPE.CHARACTER_DEVICE, 0);
      return ERRNO.SUCCESS;
    },
    fd_prestat_get: async (fd: number, out: number) => {
      const entry = fds.get(fd);
      if (entry?.kind !== 'dir' || entry.preopen === undefined) return ERRNO.BADF;
      put8(out, 0);
      put32(out + 4, encoder.encode(entry.preopen).byteLength);
      return ERRNO.SUCCESS;
    },
    fd_prestat_dir_name: async (fd: number, ptr: number, len: number) => {
      const entry = fds.get(fd);
      if (entry?.kind !== 'dir' || entry.preopen === undefined) return ERRNO.BADF;
      bytesAt(ptr, len).set(encoder.encode(entry.preopen).subarray(0, len));
      return ERRNO.SUCCESS;
    },
    fd_readdir: async (fd: number, buf: number, bufLen: number, cookie: bigint, bufUsed: number) => {
      const entry = fds.get(fd);
      if (entry?.kind !== 'dir') return entry ? ERRNO.NOTDIR : ERRNO.BADF;
      const names = (await fs.readdir(entry.path)).sort();
      let offset = 0;
      for (let i = Number(cookie); i < names.length && offset < bufLen; i++) {
        const name = encoder.encode(names[i]!);
        const type = await fs.stat(resolveExecPath(entry.path, names[i]!)).then(statType, () => FILETYPE.UNKNOWN);
        const record = new Uint8Array(24 + name.byteLength);
        const recordView = new DataView(record.buffer);
        recordView.setBigUint64(0, BigInt(i + 1), true);
        recordView.setBigUint64(8, BigInt(i + 1), true);
        recordView.setUint32(16, name.byteLength, true);
        recordView.setUint8(20, type);
        record.set(name, 24);
        const copied = record.subarray(0, Math.min(record.byteLength, bufLen - offset));
        bytesAt(buf + offset, copied.byteLength).set(copied);
        offset += copied.byteLength;
      }
      put32(bufUsed, offset);
      return ERRNO.SUCCESS;
    },
    path_open: async (_dirfd: number, _dirflags: number, pathPtr: number, pathLen: number, oflags: number, _rightsBase: bigint, _rightsInheriting: bigint, fdflags: number, out: number) => {
      const path = resolveGuest(pathPtr, pathLen);
      const st = await fs.stat(path).catch(() => undefined);
      if (st?.isDirectory) {
        fds.set(nextFd, { kind: 'dir', path });
        put32(out, nextFd++);
        return ERRNO.SUCCESS;
      }
      if (oflags & OFLAG_DIRECTORY) return st ? ERRNO.NOTDIR : ERRNO.NOENT;
      if (st && (oflags & OFLAG_CREAT) && (oflags & OFLAG_EXCL)) return ERRNO.EXIST;
      let data: Uint8Array;
      let dirty = false;
      if (!st) {
        if (!(oflags & OFLAG_CREAT)) return ERRNO.NOENT;
        data = new Uint8Array(0);
        await fs.writeFileBytes(path, data);
      } else if (oflags & OFLAG_TRUNC) {
        data = new Uint8Array(0);
        dirty = true;
      } else {
        data = await fs.readFileBytes(path);
      }
      fds.set(nextFd, { kind: 'file', path, buf: data, size: data.byteLength, pos: 0, append: (fdflags & FDFLAG_APPEND) !== 0, dirty });
      put32(out, nextFd++);
      return ERRNO.SUCCESS;
    },
    path_filestat_get: async (_fd: number, _flags: number, pathPtr: number, pathLen: number, out: number) => {
      const st = await fs.stat(resolveGuest(pathPtr, pathLen));
      writeFilestat(out, statType(st), st.isDirectory ? 0 : st.size);
      return ERRNO.SUCCESS;
    },
    path_create_directory: async (_fd: number, pathPtr: number, pathLen: number) => {
      await fs.mkdir(resolveGuest(pathPtr, pathLen));
      return ERRNO.SUCCESS;
    },
    path_remove_directory: async (_fd: number, pathPtr: number, pathLen: number) => {
      await fs.rm(resolveGuest(pathPtr, pathLen));
      return ERRNO.SUCCESS;
    },
    path_unlink_file: async (_fd: number, pathPtr: number, pathLen: number) => {
      const path = resolveGuest(pathPtr, pathLen);
      if ((await fs.stat(path)).isDirectory) return ERRNO.ISDIR;
      await fs.rm(path);
      return ERRNO.SUCCESS;
    },
    path_rename: async (_oldFd: number, oldPtr: number, oldLen: number, _newFd: number, newPtr: number, newLen: number) => {
      await fs.rename(resolveGuest(oldPtr, oldLen), resolveGuest(newPtr, newLen));
      return ERRNO.SUCCESS;
    },
  };

  const writeStrings = (items: string[], ptrs: number, bufPtr: number): void => {
    let at = bufPtr;
    items.forEach((item, i) => {
      put32(ptrs + i * 4, at);
      const bytes = encoder.encode(item);
      bytesAt(at, bytes.byteLength + 1).set([...bytes, 0]);
      at += bytes.byteLength + 1;
    });
  };

  const guarded = (fn: (...args: never[]) => Promise<number>) => async (...args: never[]): Promise<number> => {
    if (state.killed) throw new WasiExit(EXIT_KILLED);
    try {
      return await fn(...args);
    } catch (error) {
      if (error instanceof WasiExit) throw error;
      return errnoOf(error);
    }
  };

  const functions: Record<string, WebAssembly.ImportValue> = {};
  for (const imp of imports) {
    const impl = impls[imp.name];
    functions[imp.name] = (impl
      ? new jspi.Suspending!(guarded(impl))
      : () => ERRNO.NOSYS) as unknown as WebAssembly.ImportValue;
  }

  let code: number;
  try {
    const instance = await WebAssembly.instantiate(module, { [WASI_MODULE]: functions });
    const exported = instance.exports['memory'];
    if (!(exported instanceof WebAssembly.Memory)) {
      await report('not a WASI command (no exported memory)');
      return 1;
    }
    memory = exported;
    const start = jspi.promising!(instance.exports['_start']);
    await start();
    code = 0;
  } catch (error) {
    if (error instanceof WasiExit) {
      code = error.code;
    } else {
      await report(messageOf(error));
      code = 1;
    }
  }
  await flushAll();
  return code;
};

export const createWasiStreamingBinary = (command: WasiCommand): StreamingHostBinary => (ctx) => {
  // A terminal stdin is read through ctx.readLine, which takes its own reader.
  const stdin = ctx.tty ? undefined : ctx.stdin.getReader();
  const state: RunState = { killed: false };
  const exit = runWasiCommand(command, ctx, stdin, state);
  return {
    exit,
    kill: () => {
      state.killed = true;
      void stdin?.cancel().catch(() => {});
    },
  };
};
