# Dusk Node compatibility TODO

Gaps between Dusk's native `node:` modules and real Node.js. Items marked
**verify** were not fully checked against the code yet.

## child_process (blocks make, cmake, installers)
- [~] `spawnSync` / `execSync` honor `encoding` (string output) — code done,
      still failing in Terbium: `spawnSync('bash', ...)` returns status 1 with
      empty stdout. Dusk has no `/bin/bash` host binary (only `/bin/sh`, `/bin/dsh`);
      the test needs `/bin/sh`, and stderr should be printed to see the error.
- [ ] Confirm `spawnSync` returns the real exit status (e.g. `exit 3` -> 3).
- [ ] `error` set with spawn error code (e.g. `ENOENT`) when the program is missing.
- [ ] `stdio: 'inherit'` passes output through to the terminal.
- [ ] `spawn` / `exec` / `execFile` streaming output and exit codes (verify).
- Smoke test: `node -e "const r=require('child_process').spawnSync('bash',['-c','echo hi; exit 3'],{encoding:'utf8'});console.log(JSON.stringify({out:r.stdout,status:r.status}))"` should print `{"out":"hi\n","status":3}`.

## Stubbed or partial modules
- `cluster`: stub; `fork()` throws `ERR_UNSUPPORTED` (no worker mode).
- `node:test`: `run()` is unsupported; test files must be executed directly.
- `http2`: unsupported (no raw HTTP/2 framing in browsers).
- `tls`: several connect options unsupported; browser TLS only.
- `process.binding`: unsupported (`ERR_UNSUPPORTED`).
- `async_hooks`: mostly no-op stubs.
- `crypto`: encrypted private keys, `KeyObject.toCryptoKey` / `KeyObject.from(CryptoKey)`, scrypt, some JWK curve types.

## Not registered in `require.ts` / `esm.ts` (verify)
- `inspector`, `wasi`, `punycode`, `domain`, `trace_events`, `sea`
- `stream/web`, `path/posix`, `path/win32`, `util/types` (check ESM side)
- Verify every entry in `require.ts` also exists in `esm.ts` (`v8`, `http2`, `dgram`, `zlib`, `worker_threads`, `module`, etc. were not confirmed).

## Network and host-limited (verify behaviour)
- `net`, `dns`, `dgram`, `http`, `https`: browser-limited; check what works.

## Not audited yet
- `fs` (watchers, streams, permissions), `os`, `process` (signals, `process.binding`), `worker_threads`, `vm`, `readline`, `repl`, `sqlite`.
