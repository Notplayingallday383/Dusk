// Streaming /usr/libexec/dusk/python3: runs `-c CODE` or `SCRIPT [args]` attached
// to the terminal, so input() prompts the user (see StreamingHostBinaryContext.readLine).
// dsh's python3 builtin hands off to this when it has a terminal and no piped stdin.
// Not under /bin, so dsh does not register it as a command.

import type { FSBackend } from './fs-backend';
import type { StreamingHostBinary } from './process-manager';
import { runPythonInteractive } from './python';

export const PYTHON_STREAM_BINARY = '/usr/libexec/dusk/python3';

const absolutePath = (cwd: string, path: string): string =>
  path.startsWith('/') ? path : `${cwd.replace(/\/$/, '')}/${path.replace(/^\.\//, '')}`;

export const createPythonStreamBinary = (deps: { fs: FSBackend }): StreamingHostBinary => (ctx) => {
  const encoder = new TextEncoder();
  const write = (text: string) => ctx.stdout(encoder.encode(text));
  const fail = async (message: string, exitCode: number): Promise<number> => {
    await ctx.stderr(encoder.encode(message));
    return exitCode;
  };

  const exit = (async (): Promise<number> => {
    const argv = ctx.args;
    if (argv[0] === '-c' && argv.length >= 2) {
      return runPythonInteractive({
        fs: deps.fs,
        code: argv[1]!,
        argv: ['<-c>', ...argv.slice(2)],
        cwd: ctx.cwd,
        env: pythonEnv(ctx.env),
        readLine: (prompt) => ctx.readLine(prompt),
        stdout: (text) => { void write(text); },
        stderr: (text) => { void ctx.stderr(encoder.encode(text)); },
      });
    }
    const script = argv[0];
    if (script === undefined || (script.startsWith('-') && script.length > 1)) {
      return fail('python3: attached mode supports -c CODE or SCRIPT only\n', 2);
    }
    const path = absolutePath(ctx.cwd, script);
    let code: string;
    try {
      code = await deps.fs.readFile(path);
    } catch (e) {
      return fail(`python3: can't open file '${script}': ${e instanceof Error ? e.message : String(e)}\n`, 2);
    }
    return runPythonInteractive({
      fs: deps.fs,
      code,
      argv: [script, ...argv.slice(1)],
      scriptPath: path,
      cwd: ctx.cwd,
      env: pythonEnv(ctx.env),
      readLine: (prompt) => ctx.readLine(prompt),
      stdout: (text) => { void write(text); },
      stderr: (text) => { void ctx.stderr(encoder.encode(text)); },
    });
  })();

  return { exit, kill: () => {} };
};

// Same environment the buffered python.exec path receives (see binaries/python3/main.ts).
const pythonEnv = (env: Record<string, string>): Record<string, string> =>
  env['VIRTUAL_ENV'] ? { VIRTUAL_ENV: env['VIRTUAL_ENV'] } : {};
