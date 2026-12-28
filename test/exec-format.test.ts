import { describe, test, expect } from 'vitest';
import { classifyExecutable, resolveExecPath } from '../src/host/exec-format';

const bytes = (...values: number[]): Uint8Array => new Uint8Array(values);
const text = (value: string): Uint8Array => new TextEncoder().encode(value);

describe('classifyExecutable', () => {
  test('detects WebAssembly by the \\0asm magic regardless of extension', () => {
    expect(classifyExecutable(bytes(0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00), '/bin/prog')).toBe('wasm');
    expect(classifyExecutable(bytes(0x00, 0x61, 0x73, 0x6d), '/home/u/prog.js')).toBe('wasm');
  });

  test('detects shebang scripts', () => {
    expect(classifyExecutable(text('#!/bin/sh\necho hi\n'), '/home/u/run')).toBe('shebang');
    expect(classifyExecutable(text('#!/usr/bin/env node\n'), '/home/u/run.sh')).toBe('shebang');
  });

  test('detects ELF, PE and Mach-O binaries as native', () => {
    expect(classifyExecutable(bytes(0x7f, 0x45, 0x4c, 0x46, 0x02), '/x')).toBe('native');
    expect(classifyExecutable(bytes(0x4d, 0x5a, 0x90, 0x00), '/x.exe')).toBe('native');
    expect(classifyExecutable(bytes(0xcf, 0xfa, 0xed, 0xfe, 0x07), '/x')).toBe('native');
    expect(classifyExecutable(bytes(0xfe, 0xed, 0xfa, 0xce), '/x')).toBe('native');
    expect(classifyExecutable(bytes(0xca, 0xfe, 0xba, 0xbe), '/x')).toBe('native');
  });

  test('keeps plain JavaScript files on the JS path', () => {
    expect(classifyExecutable(text('console.log(1);'), '/home/u/hello.js')).toBe('js');
    expect(classifyExecutable(text('export {};'), '/home/u/hello.mjs')).toBe('js');
    expect(classifyExecutable(text('module.exports = 1;'), '/home/u/hello.CJS')).toBe('js');
  });

  test('falls back to shell script for anything else', () => {
    expect(classifyExecutable(text('echo hi\n'), '/home/u/run.sh')).toBe('script');
    expect(classifyExecutable(text('echo hi\n'), '/home/u/run')).toBe('script');
    expect(classifyExecutable(bytes(), '/home/u/empty')).toBe('script');
  });

  test('does not treat a short or partial magic as a match', () => {
    expect(classifyExecutable(bytes(0x00, 0x61), '/x')).toBe('script');
    expect(classifyExecutable(bytes(0x7f, 0x45), '/x')).toBe('script');
    expect(classifyExecutable(bytes(0x23), '/x')).toBe('script');
  });
});

describe('resolveExecPath', () => {
  test('resolves relative paths against the base and normalises dot segments', () => {
    expect(resolveExecPath('/home/u', './prog.wasm')).toBe('/home/u/prog.wasm');
    expect(resolveExecPath('/home/u', '../bin/./tool')).toBe('/home/bin/tool');
    expect(resolveExecPath('/home/u', '/abs//path/')).toBe('/abs/path');
  });
});
