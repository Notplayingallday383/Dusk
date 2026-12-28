import type { StreamingHostBinary } from './process-manager';

// Dispatches executables on their leading bytes rather than their extension.
// `wasm`: WebAssembly module run as a WASI preview1 command.
// `shebang`: `#!` script; keeps the existing behaviour of evaluating the body as JS.
// `native`: ELF / PE / Mach-O; the browser cannot run native code.
// `js`: a plain JavaScript file (by extension) evaluated as before.
// `script`: anything else; run as a shell script through dsh, like ENOEXEC.
export type ExecutableFormat = 'wasm' | 'shebang' | 'native' | 'js' | 'script';

const WASM_MAGIC: readonly number[] = [0x00, 0x61, 0x73, 0x6d];
const SHEBANG: readonly number[] = [0x23, 0x21];
const NATIVE_MAGICS: readonly (readonly number[])[] = [
  [0x7f, 0x45, 0x4c, 0x46], // ELF
  [0x4d, 0x5a], // MZ (PE)
  [0xfe, 0xed, 0xfa, 0xce], // Mach-O 32-bit, big-endian
  [0xfe, 0xed, 0xfa, 0xcf], // Mach-O 64-bit, big-endian
  [0xce, 0xfa, 0xed, 0xfe], // Mach-O 32-bit, little-endian
  [0xcf, 0xfa, 0xed, 0xfe], // Mach-O 64-bit, little-endian
  [0xca, 0xfe, 0xba, 0xbe], // Mach-O universal binary
];
const JS_FILE = /\.(?:m|c)?js$/i;

const startsWith = (bytes: Uint8Array, magic: readonly number[]): boolean =>
  bytes.length >= magic.length && magic.every((byte, i) => bytes[i] === byte);

export const classifyExecutable = (bytes: Uint8Array, path: string): ExecutableFormat => {
  if (startsWith(bytes, WASM_MAGIC)) return 'wasm';
  if (startsWith(bytes, SHEBANG)) return 'shebang';
  if (NATIVE_MAGICS.some((magic) => startsWith(bytes, magic))) return 'native';
  return JS_FILE.test(path) ? 'js' : 'script';
};

export const resolveExecPath = (base: string, path: string): string => {
  const parts: string[] = [];
  for (const part of (path.startsWith('/') ? path : `${base}/${path}`).split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return '/' + parts.join('/');
};

export const createExecFormatErrorBinary = (name: string): StreamingHostBinary => async ({ stderr }) => {
  await stderr(new TextEncoder().encode(`${name}: cannot execute binary file: Exec format error\n`));
  return { exit: Promise.resolve(126), kill: () => {} };
};
