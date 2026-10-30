// /bin/dsh — Dusk SHell. DuskJS binary wrapping just-bash's Bash class.
//
// Also aliased as /bin/sh and /bin/jsh (see host/process-manager.ts:319+).
// Provides ~90 commands (grep, sed, awk, find, sort, uniq, cut, cp, mv, tar,
// jq, printf, tee, base64, xargs, and more) via the vendored just-bash source
// (Apache-2.0, Vercel Labs — see /NOTICE).
//
// Usage:
//   dsh -c "grep -r TODO /src"     # inline script
//   dsh                            # interactive REPL
//   dsh script.sh                  # run script file
//
// Filesystem: dsh runs against DuskJS's TFS directly via the TfsFs adapter.
// Writes are immediately visible to other binaries and persist across dsh
// invocations. Symlinks/hardlinks/chmod/utimes are degraded (TFS lacks them);
// see tfs-fs.ts for the coverage matrix.

import { Bash } from '../../vendor/just-bash/Bash';
import { TfsFs } from './tfs-fs';
import { python3Command, pythonCommand } from './commands/python3-command';
import { dpmCommand } from './commands/dpm-command';
import { curlCommand } from './commands/curl-command';

type ProcessGlobal = {
  argv: string[];
  env: Record<string, string>;
  cwd: () => string;
  exit?: (n: number) => void;
  stdin?: { read: () => Uint8Array | null };
  stdout: { write: (d: string | Uint8Array) => unknown };
  stderr: { write: (d: string | Uint8Array) => unknown };
};

type ProcessIpc = {
  send: (message: unknown) => { value?: unknown; error?: string };
};

type FsGlobal = {
  promises: {
    readFile: (path: string) => Promise<string>;
  };
  readFile: (path: string) => string;
  writeFile: (path: string, data: string) => void;
  readdir: (path: string) => string[];
  mkdir: (path: string, recursive: boolean) => void;
  exists: (path: string) => boolean;
  stat: (path: string) => { isFile: boolean; isDirectory: boolean; size?: number };
};

type TerbiumSettings = {
  version?: string;
  accent?: string;
  'accent-color'?: string;
  accentColor?: string;
  theme?: string;
  'host-name'?: string;
};

const getProc = (): ProcessGlobal | undefined =>
  (globalThis as Record<string, unknown>)['process'] as ProcessGlobal | undefined;

const getFs = (): FsGlobal | undefined =>
  (globalThis as Record<string, unknown>)['__fs'] as FsGlobal | undefined;

const getIpc = (): ProcessIpc | undefined =>
  (globalThis as { ipc?: ProcessIpc }).ipc;

const readTerbiumSettings = async (fs: FsGlobal | undefined, path: string): Promise<TerbiumSettings | null> => {
  if (!fs) return null;
  try {
    const value: unknown = JSON.parse(await fs.promises.readFile(path));
    return value && typeof value === 'object' ? value as TerbiumSettings : null;
  } catch {
    return null;
  }
};

const normalizeAccent = (accent: string | undefined): string | null => {
  if (!accent) return null;
  const value = accent.trim();
  if (/^#[0-9a-f]{6}$/i.test(value)) return value;
  if (/^#[0-9a-f]{3}$/i.test(value)) return '#' + value.slice(1).split('').map((part) => part + part).join('');
  return null;
};

const ansiColor = (hex: string): string => {
  const value = Number.parseInt(hex.slice(1), 16);
  return `\x1b[38;2;${(value >> 16) & 255};${(value >> 8) & 255};${value & 255}m`;
};

const historyPath = (proc: ProcessGlobal): string => {
  const home = proc.env.HOME || `/home/${proc.env.USER || 'terbium'}`;
  return `${home.replace(/\/$/, '')}/.bash_history`;
};

const readFirstSettings = async (fs: FsGlobal | undefined, paths: string[]): Promise<TerbiumSettings | null> => {
  for (const path of paths) {
    const settings = await readTerbiumSettings(fs, path);
    if (settings) return settings;
  }
  return null;
};

const loadHistory = (fs: FsGlobal | undefined, proc: ProcessGlobal): string[] => {
  if (!fs) return [];
  try {
    return fs.readFile(historyPath(proc)).split('\n').filter((line) => line.length > 0);
  } catch {
    return [];
  }
};

const saveHistory = (fs: FsGlobal | undefined, proc: ProcessGlobal, history: string[]): void => {
  if (!fs) return;
  try {
    fs.writeFile(historyPath(proc), history.slice(-1000).join('\n') + (history.length > 0 ? '\n' : ''));
  } catch { /* History persistence must not terminate the shell. */ }
};

const readStdinSync = (): Uint8Array | null => {
  const ipc = (globalThis as { ipc?: { send: (m: unknown) => { value?: unknown; error?: string } } }).ipc;
  if (!ipc) return null;
  try {
    const r = ipc.send({ f: 'proc.readStdin' });
    if (r.error) return null;
    const v = r.value;
    if (v === null || v === undefined) return null;
    if (Array.isArray(v)) return new Uint8Array(v as number[]);
    return null;
  } catch { return null; }
};

const collectStdinAll = (): string => {
  let s = '';
  while (true) {
    const chunk = readStdinSync();
    if (chunk === null) break;
    if (chunk.length === 0) {
      // Poll gap; yield briefly. Engine setTimeout is fake so this is a no-op
      // but keeps the loop from being a hot spin under real timers.
      const deadline = Date.now() + 1;
      while (Date.now() < deadline) { /* */ }
      // If nothing new arrives on two consecutive polls, assume caller isn't
      // sending more. Break to avoid hanging waiting for close.
      const followup = readStdinSync();
      if (followup === null) break;
      if (followup.length === 0) break;
      for (let i = 0; i < followup.length; i++) s += String.fromCharCode(followup[i]!);
      continue;
    }
    for (let i = 0; i < chunk.length; i++) s += String.fromCharCode(chunk[i]!);
  }
  return s;
};

// Wire positional args into the shell's $0, $1, $#, $@, $* — matching
// bash -c script args... behavior. just-bash surfaces these through the
// exec env under keys "0", "1", "#", etc. (see vendor/…/commands/bash/bash.ts).
const buildPositionalEnv = (scriptName: string, args: string[]): Record<string, string> => {
  const env: Record<string, string> = {
    '0': scriptName,
    '#': String(args.length),
    '@': args.join(' '),
    '*': args.join(' '),
  };
  args.forEach((a, i) => { env[String(i + 1)] = a; });
  return env;
};

// dsh tracks its own cwd across interactive lines so `cd` persists. First
// call gets the process's cwd; subsequent calls reuse whatever the last
// exec left in state (which just-bash updates in state.cwd on cd).
let dshCwdState: string | null = null;

const composeNpmPath = (cwd: string, basePath: string): string => {
  const entries: string[] = [];
  const seen = new Set<string>();
  const add = (entry: string): void => {
    if (!seen.has(entry)) {
      seen.add(entry);
      entries.push(entry);
    }
  };

  let directory = cwd === '/' ? '/' : cwd.replace(/\/+$/, '');
  while (true) {
    add(`${directory === '/' ? '' : directory}/node_modules/.bin`);
    if (directory === '/') break;
    const parent = directory.slice(0, directory.lastIndexOf('/')) || '/';
    directory = parent;
  }
  for (const entry of basePath.split(':')) add(entry);
  return entries.join(':');
};

const runRegisteredHostBinary = (script: string, proc: ProcessGlobal): { stdout: string; stderr: string; status: number } | null => {
  const match = /^(\/\S+|\S+)(?:\s+([\s\S]*))?$/.exec(script.trim());
  if (!match) return null;
  const command = match[1]!;
  // Interactive shell builtins (especially `cd`) must run inside just-bash so
  // their state changes are retained by runOnce. Only route explicit paths
  // and host-backed package-manager commands through the process bridge.
  const hostCommands = new Set(['dpm', 'npm', 'npx', 'pnpm', 'dpx', 'python', 'python3', 'node']);
  const name = command.startsWith('/') ? command : hostCommands.has(command) ? `/bin/${command}` : '';
  if (!name) return null;
  const ipc = getIpc();
  if (!ipc) return null;
  const args = match[2] ? match[2].trim().split(/\s+/).filter(Boolean) : [];
  const response = ipc.send({
    f: 'process.spawnSync',
    command: name,
    args,
    options: { cwd: proc.cwd(), env: proc.env ?? {} },
  });
  try {
    const debug = (globalThis as { ipc?: { send: (message: unknown) => unknown } }).ipc;
    debug?.send({ f: 'dsh.hostBinaryAttempt', command: name, args });
  } catch { /* diagnostics only */ }
  if (response.error || !response.value) return null;
  const result = response.value as { stdout?: number[]; stderr?: number[]; status?: number };
  const decode = (bytes?: number[]): string => bytes ? String.fromCharCode(...bytes) : '';
  return { stdout: decode(result.stdout), stderr: decode(result.stderr), status: result.status ?? 0 };
};

const runBareRegisteredBinary = async (bash: Bash, script: string): Promise<{ stdout: string; stderr: string; status: number } | null> => {
  const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(script.trim());
  if (!match || match[1] === 'cd') return null;
  const command = match[1]!;
  const proc = getProc();
  if (!proc) return null;
  const ipc = getIpc();
  if (!ipc) return null;
  const registered = ipc.send({ f: 'process.hasHostBinary', command: `/bin/${command}` });
  if (registered.error || registered.value !== true) return null;
  const args = match[2] ? match[2].trim().split(/\s+/).filter(Boolean) : [];
  const response = ipc.send({
    f: 'process.spawnSync',
    command: `/bin/${command}`,
    args,
    options: { cwd: dshCwdState ?? proc.cwd(), env: proc.env ?? {} },
  });
  if (response.error || !response.value) return null;
  const result = response.value as { stdout?: number[]; stderr?: number[]; status?: number };
  const decode = (bytes?: number[]): string => bytes ? String.fromCharCode(...bytes) : '';
  return { stdout: decode(result.stdout), stderr: decode(result.stderr), status: result.status ?? 0 };
};

const runOnce = async (
  bash: Bash,
  script: string,
  stdin: string,
  positionalArgs: string[] = [],
  scriptName = 'dsh',
): Promise<number> => {
  const proc = getProc();
  if (dshCwdState === null) dshCwdState = proc?.cwd ? proc.cwd() : '/';
  const positionalEnv = positionalArgs.length > 0 || scriptName !== 'dsh'
    ? buildPositionalEnv(scriptName, positionalArgs)
    : {};
  const path = proc?.env?.PATH ?? '/usr/local/bin:/usr/bin:/bin';
  const opts: Parameters<Bash['exec']>[1] = {
    cwd: dshCwdState,
    stdin,
    env: { ...(proc?.env ?? {}), ...positionalEnv, PATH: composeNpmPath(dshCwdState, path) },
  };
  const result = await bash.exec(script, opts);
  // Persist any cd from this invocation. just-bash's exec restores state.cwd
  // after the call, but exposes the final PWD via result.env. Pull that
  // out and use it as our next cwd — this is how the interactive prompt
  // gets `cd /tmp` to persist between lines.
  const nextPwd = result.env?.['PWD'];
  if (typeof nextPwd === 'string' && nextPwd.length > 0) dshCwdState = nextPwd;
  if (result.stdout) {
    if (result.stdoutKind === 'bytes') {
      const bytes = new Uint8Array(result.stdout.length);
      for (let i = 0; i < result.stdout.length; i++) bytes[i] = result.stdout.charCodeAt(i) & 0xff;
      proc?.stdout.write(bytes);
    } else {
      proc?.stdout.write(result.stdout);
    }
  }
  if (result.stderr) proc?.stderr.write(result.stderr);
  return result.exitCode;
};

// Inspect a value the way node's REPL does. Not a full util.inspect, but
// enough to differentiate strings, numbers, objects, arrays, functions,
// undefined, and errors. Cycle-safe within 3 levels.
const inspect = (v: unknown, depth = 0): string => {
  if (depth > 3) return '...';
  if (v === undefined) return 'undefined';
  if (v === null) return 'null';
  const t = typeof v;
  if (t === 'string') return "'" + String(v).replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'";
  if (t === 'number' || t === 'boolean' || t === 'bigint') return String(v);
  if (t === 'function') {
    const name = (v as { name?: string }).name;
    return '[Function: ' + (name || 'anonymous') + ']';
  }
  if (t === 'symbol') return String(v);
  if (v instanceof Error) return v.stack ? String(v.stack) : (v.name + ': ' + v.message);
  if (Array.isArray(v)) {
    if (v.length === 0) return '[]';
    return '[ ' + v.slice(0, 100).map((x) => inspect(x, depth + 1)).join(', ') +
      (v.length > 100 ? ', ...' + (v.length - 100) + ' more' : '') + ' ]';
  }
  if (t === 'object') {
    try {
      const keys = Object.keys(v as object);
      if (keys.length === 0) return '{}';
      const parts = keys.slice(0, 50).map((k) => k + ': ' + inspect((v as Record<string, unknown>)[k], depth + 1));
      return '{ ' + parts.join(', ') + (keys.length > 50 ? ', ...' + (keys.length - 50) + ' more' : '') + ' }';
    } catch { return '[object]'; }
  }
  return String(v);
};

// A minimal node-like REPL. Persists a shared context (`replCtx`) across
// lines so users can define variables and reuse them. Supports `.exit`,
// `.help`, `.clear`, and multi-line via trailing backslash.
const runNodeRepl = async (
  stdout: { write: (d: string | Uint8Array) => unknown },
  stderr: { write: (d: string | Uint8Array) => unknown },
  readLine: () => Promise<string | null>,
): Promise<void> => {
  stdout.write('Welcome to DuskJS node REPL. Type .help for commands, .exit to leave.\n');
  // Shared eval context. We wrap in a Proxy so `with` intercepts ALL
  // identifier lookups on it — otherwise bare assignments (`y = 100`) fall
  // through to globalThis instead of landing on ctx.
  //
  // The has-trap returns true for everything, forcing `with` to route every
  // identifier through our get-trap. The get-trap first checks ctx (user
  // state), then globalThis (so `console`, `require`, `Math`, etc. still
  // resolve). The set-trap stores exclusively on ctx.
  const state: Record<string, unknown> = Object.create(null);
  const ctxProxy = new Proxy(state, {
    has(_target, key): boolean {
      // CRITICAL: `eval` must NOT resolve through the with-scope. If the
      // has-trap returns true for 'eval', then `eval(code)` inside `with`
      // becomes an aliased/indirect eval per ECMA-262 §19.2.1 — indirect
      // eval runs in global scope and does NOT inherit the enclosing
      // async function's status, which makes top-level `await` in `code`
      // throw "await is only valid in async functions". Returning false
      // here lets `eval` resolve as a normal free binding (the direct
      // builtin), which preserves direct-eval semantics: same lexical
      // scope, same async status, same strictness.
      //
      // We also exclude 'arguments' for the same class of reason (avoid
      // shadowing the async function's synthetic arguments object).
      if (typeof key === 'string' && (key === 'eval' || key === 'arguments')) return false;
      return true;
    },
    get(target, key: PropertyKey): unknown {
      if (key === Symbol.unscopables) return undefined;
      if (key in target) return (target as Record<PropertyKey, unknown>)[key];
      return (globalThis as unknown as Record<PropertyKey, unknown>)[key];
    },
    set(target, key: PropertyKey, value: unknown): boolean {
      (target as Record<PropertyKey, unknown>)[key] = value;
      return true;
    },
    deleteProperty(target, key: PropertyKey): boolean {
      return delete (target as Record<PropertyKey, unknown>)[key];
    },
  });
  const ctx = ctxProxy as unknown as Record<string, unknown>;
  let buffered = '';
  const promptPrimary = '> ';
  const promptContinue = '... ';
  while (true) {
    stdout.write(buffered.length === 0 ? promptPrimary : promptContinue);
    const line = await readLine();
    if (line === null) { stdout.write('\n'); return; }
    const raw = line;
    if (buffered.length === 0) {
      const cmd = raw.trim();
      if (cmd === '.exit' || cmd === '.quit') return;
      if (cmd === '.help') {
        stdout.write('.help    show this help\n.exit    return to dsh\n.clear   reset REPL context\n(end a line with \\ to continue on the next line)\n');
        continue;
      }
      if (cmd === '.clear') {
        for (const k of Object.keys(state)) delete state[k];
        stdout.write('context cleared.\n');
        continue;
      }
    }
    // Multi-line continuation on trailing backslash.
    if (raw.endsWith('\\')) {
      buffered += raw.slice(0, -1) + '\n';
      continue;
    }
    const code = buffered + raw;
    buffered = '';
    if (!code.trim()) continue;
    // Evaluate. Wrap in async fn so `await` at top level works. Use `with`
    // on ctx to make bare assignments (`x = 5`) persist across lines.
    //
    // Known limitation: `var`/`let`/`const` declarations and `function foo`
    // declarations scope to this eval frame and do NOT persist across lines
    // — the underlying eval runs in strict mode via `new Function`. Users
    // wanting cross-line state should assign bare (no keyword). Node's real
    // REPL rewrites source to hoist these; that's more work than we need.
    let result: unknown;
    let threw = false;
    try {
      // Wrap in `new Function(...)` (non-strict) so `with (__ctx)` is legal
      // — AsyncFunction bodies are always strict and would reject `with`.
      // Inside, an async IIFE hosts `eval(code)`. The critical bit: our
      // Proxy's has-trap now returns false for 'eval' (see ctxProxy above),
      // so `eval` resolves as the direct free binding — this is DIRECT eval,
      // which inherits the enclosing arrow's async status. That's what makes
      // top-level `await` legal in `code`. Making eval resolve through
      // `with` (indirect eval) would silently break async — SpiderMonkey
      // reports "await is only valid in async functions" in that path.
      // eslint-disable-next-line no-new-func
      const fn = new Function('__ctx',
        'with (__ctx) { return (async () => { return eval(' + JSON.stringify(code) + '); })(); }');
      result = await (fn as (c: Record<string, unknown>) => Promise<unknown>)(ctx);
    } catch (e) {
      threw = true;
      // SpiderMonkey's Error.stack does NOT include the `name: message`
      // header line (unlike V8), so relying on stack alone hides the actual
      // error text. Always print the header line first, then the stack for
      // context. This is what makes REPL errors debuggable.
      if (e instanceof Error) {
        const header = (e.name || 'Error') + ': ' + (e.message || String(e));
        const stack = e.stack ? String(e.stack) : '';
        // If the stack already begins with the header (some engines do this),
        // don't duplicate it.
        const body = stack && !stack.startsWith(header) ? header + '\n' + stack : (stack || header);
        stderr.write('Uncaught ' + body + '\n');
      } else {
        stderr.write('Uncaught ' + String(e) + '\n');
      }
    }
    if (!threw && result !== undefined) {
      stdout.write(inspect(result) + '\n');
    }
  }
};

const runInteractive = async (bash: Bash): Promise<number> => {
  const proc = getProc();
  if (!proc) return 1;
  const stdout = proc.stdout;
  const stderr = proc.stderr;
  const ipc = (globalThis as { ipc?: { send: (m: unknown) => { value?: unknown; error?: string } } }).ipc;
  if (!ipc) { stderr.write('dsh: no stdin available\n'); return 1; }

  const readStdin = (): Uint8Array | null => {
    try {
      const r = ipc.send({ f: 'proc.readStdin' });
      if (r.error) return null;
      const v = r.value;
      if (v === null || v === undefined) return null;
      if (Array.isArray(v)) return new Uint8Array(v as number[]);
      return null;
    } catch { return null; }
  };
  const decode = (bytes: Uint8Array): string => {
    let s = '';
    for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]!);
    return s;
  };

  // A shared line-buffered reader so both dsh mode and node REPL mode can
  // pull one line at a time from the same stdin stream.
  let lineBuf = '';
  const readLine = async (): Promise<string | null> => {
    while (true) {
      const nl = lineBuf.indexOf('\n');
      if (nl !== -1) {
        const line = lineBuf.slice(0, nl);
        lineBuf = lineBuf.slice(nl + 1);
        return line;
      }
      const chunk = readStdin();
      if (chunk === null) {
        if (lineBuf.length > 0) { const rest = lineBuf; lineBuf = ''; return rest; }
        return null;
      }
      if (chunk.length === 0) {
        await new Promise<void>((r) => setTimeout(r, 5));
        continue;
      }
      lineBuf += decode(chunk);
    }
  };

  const fs = getFs();
  const env = proc.env ?? {};
  const user = env.USER || env.LOGNAME || 'terbium';
  const userSettings = await readFirstSettings(fs, [
    `/home/${user}/settings.json`,
    `/apps/user/${user}/settings.json`,
  ]);
  const systemSettings = await readFirstSettings(fs, [
    '/system/etc/terbium/settings.json',
    '/etc/terbium/settings.json',
  ]);
  const hostname = systemSettings?.['host-name'] || env.HOSTNAME || 'duskjs';
  const version = systemSettings?.version || env.TERBIUM_VERSION || 'unknown';
  const accent = normalizeAccent(
    env.TERBIUM_ACCENT || userSettings?.accent || userSettings?.['accent-color'] || userSettings?.accentColor ||
    systemSettings?.accent || systemSettings?.['accent-color'] || systemSettings?.accentColor,
  );
  const reset = '\x1b[0m';
  const white = '\x1b[97m';
  const prompt = (): string => {
    const cwd = dshCwdState ?? proc.cwd();
    const identity = accent ? `${ansiColor(accent)}${user}@${hostname}${reset}` : `${user}@${hostname}`;
    return `${identity} ${white}~ ${cwd}: ${reset}`;
  };

  const history = loadHistory(fs, proc);
  let historyIndex = history.length;
  const pty = (globalThis as { process?: { pty?: { setHistory?: (entries: string[]) => void } } }).process?.pty;
  pty?.setHistory?.(history);
  let exitCode = 0;
  stdout.write(`${white}TerbiumOS [Version: ${version}]${reset}\n`);
  stdout.write(`${white}Type 'help' for a list of commands.${reset}\n`);
  while (true) {
    stdout.write(prompt());
    const line = await readLine();
    if (line === null) break;
    const script = line.trim();
    if (script.length === 0) continue;
    if (script === 'history -c') {
      history.length = 0;
      historyIndex = 0;
      saveHistory(fs, proc, history);
      continue;
    }
    if (history.length === 0 || history[history.length - 1] !== script) history.push(script);
    historyIndex = history.length;
    pty?.setHistory?.(history);
    saveHistory(fs, proc, history);
    if (script === 'exit' || script === 'quit') {
      stdout.write('\n');
      return exitCode;
    }
    // `node` (with no args) enters the interactive REPL mode. This is a
    // dsh-side hijack — the js-exec/node command in the registry only handles
    // -c/-e/file mode; interactive belongs at the shell level.
    if (script === 'node') {
      try {
        await runNodeRepl(stdout, stderr, readLine);
      } catch (e) {
        stderr.write('node: ' + String(e) + '\n');
      }
      continue;
    }
    try {
      const hostResult = runRegisteredHostBinary(script, proc);
      if (hostResult) {
        if (hostResult.stdout) stdout.write(hostResult.stdout);
        if (hostResult.stderr) stderr.write(hostResult.stderr);
        exitCode = hostResult.status;
      } else {
        const bareResult = await runBareRegisteredBinary(bash, script);
        if (bareResult) {
          if (bareResult.stdout) stdout.write(bareResult.stdout);
          if (bareResult.stderr) stderr.write(bareResult.stderr);
          exitCode = bareResult.status;
        } else {
          exitCode = await runOnce(bash, script, '');
        }
      }
    } catch (e) {
      stderr.write('dsh: ' + String(e) + '\n');
      exitCode = 2;
    }
  }
  return exitCode;
};

export const main = async (): Promise<number> => {
  const proc = getProc();
  const fs = getFs();
  if (!proc) return 1;

  const argv = proc.argv;
  const args = argv.slice(1);

  // Parse flags: -c script, --version, -h/--help, script file.
  let scriptInline: string | null = null;
  let scriptFile: string | null = null;
  let showHelp = false;
  let showVersion = false;
  const scriptArgs: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '-c' && i + 1 < args.length) {
      scriptInline = args[i + 1]!;
      i++;
      // any remaining args are $0, $1, ... for the script
      for (let j = i + 1; j < args.length; j++) scriptArgs.push(args[j]!);
      break;
    } else if (a === '--version' || a === '-v') {
      showVersion = true;
    } else if (a === '--help' || a === '-h') {
      showHelp = true;
    } else if (a === '-') {
      // Read script from stdin
      scriptInline = collectStdinAll();
      break;
    } else if (!a.startsWith('-')) {
      scriptFile = a;
      for (let j = i + 1; j < args.length; j++) scriptArgs.push(args[j]!);
      break;
    }
  }

  if (showHelp) {
    proc.stdout.write('Terbium DSH — Terbium Shell (powered by just-bash)\n');
    proc.stdout.write('Usage: dsh [-c script] [script-file] [args...]\n');
    proc.stdout.write('Options:\n');
    proc.stdout.write('  -c script     Run inline script and exit\n');
    proc.stdout.write('  -             Read script from stdin\n');
    proc.stdout.write('  --version     Print version and exit\n');
    proc.stdout.write('  --help        Print this help and exit\n');
    if (proc.exit) proc.exit(0);
    return 0;
  }

  if (showVersion) {
    const fsForVersion = getFs();
    let version = proc.env.TERBIUM_VERSION || 'unknown';
    if (fsForVersion) {
      const settings = await readFirstSettings(fsForVersion, ['/system/etc/terbium/settings.json', '/etc/terbium/settings.json']);
      version = settings?.version || version;
    }
    proc.stdout.write(`TerbiumOS [Version: ${version}]\n`);
    if (proc.exit) proc.exit(0);
    return 0;
  }

  // Build a just-bash environment backed by DuskJS's TFS. Writes hit TFS
  // immediately and are visible to other binaries (no snapshotting).
  if (!fs) {
    proc.stderr.write('dsh: __fs global missing; TFS bridge unavailable\n');
    if (proc.exit) proc.exit(1);
    return 1;
  }
  const jbFs = new TfsFs();

  const bash = new Bash({
    fs: jbFs,
    // Enable JS: registers `js-exec` and `node` commands that route to a
    // DuskJS-native in-engine eval (see vendor/just-bash/commands/js-exec/).
    javascript: true,
    // Custom DuskJS commands: python3 (via host Pyodide bridge). See
    // ./commands/. Each of these routes IPC through
    // the same channel other host funcs use (fs.*, net.*).
    customCommands: [
      curlCommand,
      python3Command,
      pythonCommand,
      dpmCommand('dpm'),
      dpmCommand('npm'),
      dpmCommand('npx'),
      dpmCommand('pnpm'),
      dpmCommand('dpx'),
    ],
  });

  let code: number;
  if (scriptInline !== null) {
    const stdin = readStdinInline();
    // For `dsh -c "script" arg0 arg1 arg2`: matches bash's -c behavior —
    // arg0 becomes $0, arg1 becomes $1, arg2 becomes $2. If no args, $0
    // defaults to 'dsh'. This is deliberately DIFFERENT from `dsh script`
    // (where $0 = script path). See POSIX sh -c behavior.
    const inlineScriptName = scriptArgs.length > 0 ? scriptArgs[0]! : 'dsh';
    const inlinePositional = scriptArgs.length > 0 ? scriptArgs.slice(1) : [];
    code = await runOnce(bash, scriptInline, stdin, inlinePositional, inlineScriptName);
  } else if (scriptFile !== null) {
    let content: string;
    try {
      if (!fs) throw new Error('__fs not available');
      content = fs.readFile(scriptFile);
    } catch (e) {
      proc.stderr.write('dsh: ' + scriptFile + ': ' + String(e) + '\n');
      if (proc.exit) proc.exit(1);
      return 1;
    }
    const stdin = readStdinInline();
    // For `dsh script.sh a b c`: $0 = script.sh, $1... = a b c.
    code = await runOnce(bash, content, stdin, scriptArgs, scriptFile);
  } else {
    code = await runInteractive(bash);
  }

  if (proc.exit) proc.exit(code);
  return code;
};

// Only collect stdin bytes if there are any immediately-available chunks;
// don't block. Used for `dsh -c ...` where the caller may pipe input or not.
const readStdinInline = (): string => {
  const first = readStdinSync();
  if (first === null || first.length === 0) return '';
  let s = '';
  for (let i = 0; i < first.length; i++) s += String.fromCharCode(first[i]!);
  // Drain any additional chunks that are immediately available.
  for (let iter = 0; iter < 1000; iter++) {
    const chunk = readStdinSync();
    if (chunk === null || chunk.length === 0) break;
    for (let i = 0; i < chunk.length; i++) s += String.fromCharCode(chunk[i]!);
  }
  return s;
};
