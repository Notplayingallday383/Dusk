# Creating Dusk Binaries Without Modifying Dusk

This guide is for agents and application authors who need to add commands to a Dusk runtime without editing `tb-dusk` itself.

The supported mechanism is a Dusk extension package. An extension is installed into the consumer's project, declares its capabilities in `dusk.extension`, and is activated by the host application through `bootRepl({ extensions })`.

## Choose An Integration

Use the smallest integration that fits the binary:

- **World JavaScript binary**: use for a normal command that should run inside a Dusk worker with access to `process`, `ipc`, and the Dusk filesystem bridge.
- **Host binary**: use for a short, host-side operation that returns a complete stdout/stderr result.
- **Streaming host binary**: use for interactive or long-running operations that need streaming stdin/stdout/stderr.
- **Dusk shell command**: use only when the command is exclusively a `dsh` builtin. This requires a Dusk core change today, so extensions should generally expose a standalone `/bin/name` binary instead.

The extension API currently registers JavaScript binary source through `DuskExtensionHost.activate()`. Host and streaming-host registration are available directly on `ProcessManager` for the application host, but are not returned by the extension activation type. Extension binaries should therefore normally be world JavaScript binaries.

## Extension Layout

A minimal extension package looks like this:

```text
terbium-hello/
  package.json
  dusk.extension
  host/
    index.ts
  world/
    hello.ts
```

`dusk.extension` declares the package's Dusk capabilities:

```json
{
  "duskExtension": 1,
  "host": {
    "entry": "host/index.js",
    "binaries": ["/bin/hello"],
    "functions": []
  }
}
```

Every binary returned by `activate()` must be declared in `host.binaries`. Every IPC function returned by `activate()` must be declared in `host.functions` using a dotted name such as `hello.lookup`.

The manifest entry must exactly match the `entry` string supplied to the host descriptor.

## World Binary

A world binary is a JavaScript source string executed as the binary process. It should export a `main` function and return an exit status. The process globals are injected by Dusk.

`world/hello.ts`:

```ts
type DuskProcess = {
  argv: string[];
  env: Record<string, string>;
  cwd: () => string;
  stdout: { write(data: string | Uint8Array): unknown };
  stderr: { write(data: string | Uint8Array): unknown };
  exit?: (status: number) => void;
};

const process = (globalThis as { process?: DuskProcess }).process;

export const main = async (): Promise<number> => {
  if (!process) return 1;
  const args = process.argv.slice(1);
  process.stdout.write(`hello ${args.join(' ')}\n`);
  return 0;
};
```

The extension host must provide the source as a string. A bundler or build step can turn the module into the self-contained source expected by Dusk. Do not import application modules at runtime unless your build embeds them into the source.

## Extension Host Adapter

The host application's adapter connects the package to Dusk's extension loader:

```ts
import type { DuskExtensionHost } from '@nightnetwork/dusk';
import helloSource from './world/hello.js?raw';

export const helloExtension: DuskExtensionHost = {
  packageName: 'terbium-hello',
  entry: 'host/index.js',
  activate: async () => ({
    funcs: {},
    binaries: {
      '/bin/hello': helloSource,
    },
  }),
};
```

If the package is distributed independently, its host entry should export the descriptor or a factory that the consumer imports and passes to `bootRepl`. The host entry is application code; Dusk does not dynamically execute arbitrary package code as a binary.

## Booting With The Extension

The consumer installs the extension and passes its descriptor to Dusk:

```ts
import { bootRepl } from '@nightnetwork/dusk';
import { helloExtension } from 'terbium-hello/host';

const repl = await bootRepl(console.log, {
  user: 'user',
  hostname: 'terbium',
  extensionCwd: '/project',
  extensions: [helloExtension],
});

const command = await repl.processManager.spawn('/bin/hello', ['world'], {
  cwd: '/home/user',
  env: {
    USER: 'user',
    HOME: '/home/user',
    HOSTNAME: 'terbium',
    PATH: '/bin',
  },
});

console.log(new TextDecoder().decode(await new Response(command.stdout).arrayBuffer()));
```

The same binary is available to `/bin/dsh` through the normal filesystem/process lookup once the extension has been activated.

## IPC Functions

If a binary needs a privileged host operation, return a `FuncTable` entry from `activate()` and call it through Dusk's IPC bridge. The function name must be declared in the manifest.

```ts
import type { DuskExtensionHost } from '@nightnetwork/dusk';

export const extension: DuskExtensionHost = {
  packageName: 'terbium-lookup',
  entry: 'host/index.js',
  activate: async () => ({
    funcs: {
      'lookup.value': (args) => {
        const key = String(args.key ?? '');
        return key === 'answer' ? 42 : null;
      },
    },
    binaries: {
      '/bin/lookup': lookupSource,
    },
  }),
};
```

Keep IPC functions narrow and validate every argument. Do not expose filesystem, network, process, or evaluation primitives as a general-purpose function.

## Host Binary APIs

For application hosts that construct a `ProcessManager` directly, a non-streaming host binary can be registered without a Dusk worker:

```ts
pm.registerHostBinary('/bin/hello-host', async ({ args, env, cwd, stdin }) => ({
  status: 0,
  stdout: `cwd=${cwd} user=${env.USER ?? 'unknown'} args=${args.join(' ')}\n`,
  stderr: stdin?.length ? `received ${stdin.length} bytes\n` : undefined,
}));
```

The callback receives:

```ts
type HostBinaryContext = {
  args: string[];
  cwd: string;
  env: Record<string, string>;
  stdin?: Uint8Array;
};
```

Return `status`, `stdout`, and `stderr`. `stdout` and `stderr` may be strings or `Uint8Array` values. This API is synchronous from the process caller's perspective except that the callback may return a promise.

## Streaming Host APIs

Use a streaming host binary for interactive programs:

```ts
pm.registerStreamingHostBinary('/bin/stream-demo', ({ stdin, stdout, stderr }) => {
  let stopped = false;

  const run = async (): Promise<number> => {
    const reader = stdin.getReader();
    try {
      while (!stopped) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) await stdout(value);
      }
      return 0;
    } catch (error) {
      await stderr(new TextEncoder().encode(String(error) + '\n'));
      return 1;
    } finally {
      reader.releaseLock();
    }
  };

  return {
    exit: run(),
    kill: () => { stopped = true; },
  };
});
```

Streaming callbacks receive `args`, `cwd`, `env`, a readable stdin stream, and async `stdout`/`stderr` writers. Always provide a `kill()` implementation and make the loop terminate when it is called.

## Aliases

An application host can add a command alias:

```ts
pm.registerAlias('/bin/hi', '/bin/hello', ['world']);
```

This makes `/bin/hi Sam` invoke `/bin/hello world Sam`. Aliases are host registrations and are not currently part of the extension activation return type.

## Security And Packaging Rules

- Use an absolute `/bin/...` path for every declared binary.
- Declare every binary and IPC function in `dusk.extension`.
- Keep the manifest `duskExtension` value at `1`.
- Set the manifest `host.entry` and `DuskExtensionHost.entry` to the same value.
- Publish through the configured trusted Dusk registry and ensure the consumer's `package-lock.json` contains a trusted `resolved` URL and `integrity` value.
- Treat `activate(fs)` as privileged host code. Validate package data before returning functions or binary source.
- Keep binary source self-contained after bundling.
- Return useful nonzero exit codes and write user-facing failures to stderr.
- Avoid changing `/bin/sh`, `/bin/dsh`, or another existing path unless replacing that command is explicitly intended.

## Agent Checklist

Before submitting a binary extension, verify:

1. The command has a unique `/bin/name` path.
2. The world source has a callable `main` entry point.
3. `package.json`, `dusk.extension`, and the host entry agree on the package name and entry path.
4. All returned binaries and IPC functions are declared in the manifest.
5. The command works with arguments, a custom cwd, and a minimal environment.
6. stdout contains only command output and stderr contains diagnostics.
7. The command exits on stdin close and responds to termination for streaming binaries.
8. The extension can be activated through `bootRepl({ extensions: [...] })` without changing `tb-dusk`.

## What Requires Core Changes

An extension cannot currently add a new built-in command directly inside DSH's `Bash` instance or alter DSH's custom command list. If a command must behave as a shell builtin, modify Dusk core only after confirming that a standalone `/bin/name` binary is insufficient. For most agent-created tools, a registered `/bin/name` binary provides the same user-facing command without touching Dusk.
