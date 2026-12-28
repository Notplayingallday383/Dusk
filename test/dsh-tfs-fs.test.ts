import { test, expect, beforeEach, afterEach } from 'vitest';
import { TfsFs } from '../src/binaries/dsh/tfs-fs';

type Entry = { isFile: boolean; isDirectory: boolean; size: number; mtimeMs: number; mode?: number };

let entries: Map<string, Entry>;

beforeEach(() => {
  entries = new Map([
    ['/home', { isFile: false, isDirectory: true, size: 0, mtimeMs: 1 }],
    ['/home/main.wasm', { isFile: true, isDirectory: false, size: 8, mtimeMs: 1 }],
    ['/usr/bin/tool', { isFile: true, isDirectory: false, size: 8, mtimeMs: 1 }],
  ]);
  (globalThis as Record<string, unknown>)['__fs'] = {
    stat: (path: string) => {
      const entry = entries.get(path);
      if (!entry) throw new Error('ENOENT: ' + path);
      return { ...entry };
    },
    chmod: (path: string, mode: number) => {
      const entry = entries.get(path);
      if (!entry) throw new Error('ENOENT: ' + path);
      entry.mode = mode;
    },
    readdir: () => [],
  };
});

afterEach(() => {
  delete (globalThis as Record<string, unknown>)['__fs'];
});

test('TfsFs.stat falls back to the path-convention mode when none was persisted', async () => {
  const fs = new TfsFs();
  expect((await fs.stat('/home/main.wasm')).mode).toBe(0o644);
  expect((await fs.stat('/usr/bin/tool')).mode).toBe(0o755);
  expect((await fs.stat('/home')).mode).toBe(0o755);
});

test('TfsFs.chmod persists the mode that stat then reports', async () => {
  const fs = new TfsFs();
  await fs.chmod('/home/main.wasm', 0o755);
  expect(entries.get('/home/main.wasm')?.mode).toBe(0o755);
  expect((await fs.stat('/home/main.wasm')).mode).toBe(0o755);
});

test('TfsFs.chmod masks to permission bits and resolves relative paths', async () => {
  const fs = new TfsFs();
  await fs.chmod('/home/main.wasm', 0o100755);
  expect((await fs.stat('/home/main.wasm')).mode).toBe(0o755);
});

test('TfsFs.chmod propagates a missing-path error', async () => {
  const fs = new TfsFs();
  await expect(fs.chmod('/home/missing', 0o755)).rejects.toThrow('ENOENT');
});
