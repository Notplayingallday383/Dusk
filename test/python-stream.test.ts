// Streaming python3 (attached mode): input() asks the terminal for a line.
// Keys are written to the process stdin the way the attached dsh path does.

import { test, expect } from 'vitest';
import { bootRepl } from '../src/index';
import { PYTHON_STREAM_BINARY } from '../src/host/python-stream';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const waitFor = async (read: () => string, marker: string, ms = 60_000): Promise<boolean> => {
  const deadline = Date.now() + ms;
  while (!read().includes(marker) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  return read().includes(marker);
};

test('streaming python3 input() prompts and receives a typed line', async () => {
  const repl = await bootRepl(() => {}, { fs: 'memory' });
  let out = '';
  const handle = await repl.processManager.spawn(
    PYTHON_STREAM_BINARY,
    ['-c', "name = input('name? ')\nprint('hi', name)"],
    { cwd: '/', env: {} },
  );
  const pump = (async () => {
    const reader = handle.stdout.getReader();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      out += decoder.decode(value, { stream: true });
    }
  })();
  expect(await waitFor(() => out, 'name? ')).toBe(true);
  await handle.stdin.write(encoder.encode('bob\r'));
  expect(await waitFor(() => out, 'hi bob')).toBe(true);
  expect(await handle.exit).toBe(0);
  await pump;
  repl.engine.terminate();
}, 180_000);

test('streaming python3 input() at end of input raises EOFError', async () => {
  const repl = await bootRepl(() => {}, { fs: 'memory' });
  let out = '';
  const handle = await repl.processManager.spawn(
    PYTHON_STREAM_BINARY,
    ['-c', 'input("q? ")'],
    { cwd: '/', env: {} },
  );
  void (async () => {
    const reader = handle.stdout.getReader();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      out += decoder.decode(value, { stream: true });
    }
  })();
  await handle.stdin.close();
  expect(await handle.exit).toBe(1);
  repl.engine.terminate();
}, 180_000);
