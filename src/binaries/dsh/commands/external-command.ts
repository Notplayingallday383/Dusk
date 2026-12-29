import type { Command, CommandContext, ExecResult } from '../../../vendor/just-bash/types';
import { latin1FromBytes } from '../../../vendor/just-bash/encoding';
import { latin1, stdinBytes } from './command-io';

type Ipc = { send: (m: unknown) => { value?: unknown; error?: string } };

interface Child {
  pid?: number;
  stdin: { write(data: Uint8Array): boolean; end(): void };
  stdout: { on(event: 'data', cb: (data?: Uint8Array) => void): void };
  stderr: { on(event: 'data', cb: (data?: Uint8Array) => void): void };
  exit: Promise<number>;
}

type Spawn = (command: string, args: string[], options: Record<string, unknown>) => Child;

const spawnAsync = ((): Spawn | undefined => {
  try {
    const load = (globalThis as { require?: (id: string) => unknown }).require;
    return (load?.('child_process') as { spawn?: Spawn } | undefined)?.spawn;
  } catch {
    return undefined;
  }
})();

const environment = (ctx: CommandContext): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(ctx.exportedEnv ?? {})) env[key] = String(value);
  for (const name of ['PATH', 'HOME', 'USER', 'PWD', 'TERM']) {
    const value = ctx.env.get(name);
    if (value !== undefined && env[name] === undefined) env[name] = value;
  }
  return env;
};

const toBytes = (value: unknown): Uint8Array => {
  if (value instanceof Uint8Array) return value;
  if (Array.isArray(value)) return Uint8Array.from(value as number[]);
  if (value && typeof value === 'object') {
    const values = Object.values(value as Record<string, unknown>);
    if (values.every((item) => typeof item === 'number')) return Uint8Array.from(values as number[]);
  }
  return new Uint8Array(0);
};

export interface ExternalCommandOptions {
  /**
   * Tell the binary its output reaches a terminal, as DUSK_TTY=<cols>x<rows>.
   * For host binaries, which get no PTY of their own (see host/uv.ts).
   */
  announceTty?: boolean;
  /**
   * Run through spawnSync even when attached to a terminal. Plain host binaries
   * are not spawnable as processes, so they can only use this path.
   */
  buffered?: boolean;
}

const runAttached = async (binary: string, args: string[], ctx: CommandContext, options: ExternalCommandOptions): Promise<ExecResult> => {
  const terminal = ctx.terminal!;
  const env = environment(ctx);
  if (options.announceTty) env['DUSK_TTY'] = `${terminal.columns()}x${terminal.rows()}`;
  const child = spawnAsync!(binary, args, { cwd: ctx.cwd, env });
  const onAbort = (): void => {
    if (child.pid !== undefined) (globalThis as { ipc?: Ipc }).ipc?.send({ f: 'process.kill', pid: child.pid, signal: 'SIGINT' });
  };
  ctx.signal?.addEventListener('abort', onAbort, { once: true });
  const encoder = new TextEncoder();
  const out = new TextDecoder();
  const err = new TextDecoder();
  child.stdout.on('data', (data) => { if (data) terminal.write(out.decode(data, { stream: true })); });
  child.stderr.on('data', (data) => { if (data) terminal.write(err.decode(data, { stream: true })); });
  let running = true;
  // Keys go to the child as typed, so the terminal must be raw while it runs.
  terminal.setRaw(true);
  const pump = (async () => {
    while (running) {
      const key = await terminal.pollKey(50);
      if (!running) break;
      if (key === null) {
        try { child.stdin.end(); } catch { /* the child has already exited */ }
        break;
      }
      if (key === undefined) continue;
      try {
        child.stdin.write(encoder.encode(key));
      } catch {
        // Ctrl-C has already signalled the child, which is gone (ESRCH).
        break;
      }
    }
  })();
  const code = await child.exit.finally(() => terminal.setRaw(false));
  ctx.signal?.removeEventListener('abort', onAbort);
  running = false;
  await pump;
  terminal.write(out.decode() + err.decode());
  return { stdout: '', stderr: '', exitCode: code };
};

const runBuffered = (binary: string, args: string[], ctx: CommandContext, commandOptions: ExternalCommandOptions): ExecResult => {
  const ipc = (globalThis as { ipc?: Ipc }).ipc;
  if (!ipc) return { stdout: '', stderr: `${binary}: process bridge unavailable\n`, exitCode: 127 };
  const stdin = latin1FromBytes(ctx.stdin);
  const env = environment(ctx);
  if (commandOptions.announceTty && ctx.terminal) env['DUSK_TTY'] = `${ctx.terminal.columns()}x${ctx.terminal.rows()}`;
  const options: Record<string, unknown> = { cwd: ctx.cwd, env };
  if (stdin.length > 0) options['stdin'] = stdinBytes(ctx);
  let reply: ReturnType<Ipc['send']>;
  try {
    reply = ipc.send({ f: 'process.spawnSync', command: binary, args, options });
  } catch (error) {
    const detail = error instanceof Error ? `${error.stack ?? error.message}` : String(error);
    return { stdout: '', stderr: `${binary}: ${detail}\n`, exitCode: 127 };
  }
  if (reply.error) return { stdout: '', stderr: `${binary}: ${reply.error}\n`, exitCode: 127 };
  const value = reply.value as { stdout?: unknown; stderr?: unknown; status?: number } | undefined;
  return {
    stdout: latin1(toBytes(value?.stdout)),
    stderr: new TextDecoder().decode(toBytes(value?.stderr)),
    exitCode: value?.status ?? 0,
    stdoutKind: 'bytes',
  };
};

export const externalCommand = (name: string, binary = `/bin/${name}`, options: ExternalCommandOptions = {}): Command => ({
  name,
  trusted: true,
  async execute(args, ctx) {
    if (ctx.terminal && spawnAsync && !options.buffered) return runAttached(binary, args, ctx, options);
    return runBuffered(binary, args, ctx, options);
  },
});
