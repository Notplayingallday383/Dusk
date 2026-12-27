// Line input for streaming host binaries. Keys typed at an attached terminal
// arrive on the process's stdin stream; this reads them one line at a time,
// echoing what the user types back through `write`.

export interface LineInput {
  readLine(prompt?: string): Promise<string | null>;
}

export const createLineInput = (
  stdin: ReadableStream<Uint8Array>,
  write: (text: string) => Promise<void>,
): LineInput => {
  const reader = stdin.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  let closed = false;
  let afterCarriageReturn = false;
  let escape: 'none' | 'esc' | 'csi' = 'none';

  const fill = async (): Promise<boolean> => {
    while (pending.length === 0) {
      if (closed) return false;
      const { value, done } = await reader.read();
      if (done) {
        closed = true;
        pending = decoder.decode();
      } else {
        pending = decoder.decode(value, { stream: true });
      }
    }
    return true;
  };

  return {
    async readLine(prompt = '') {
      if (prompt) await write(prompt);
      let line = '';
      while (await fill()) {
        const ch = pending[0]!;
        pending = pending.slice(1);
        if (ch === '\n' && afterCarriageReturn) { afterCarriageReturn = false; continue; }
        afterCarriageReturn = ch === '\r';
        if (escape === 'esc') { escape = ch === '[' || ch === 'O' ? 'csi' : 'none'; continue; }
        if (escape === 'csi') { if (ch >= '@' && ch <= '~') escape = 'none'; continue; }
        if (ch === '\x1b') { escape = 'esc'; continue; }
        if (ch === '\r' || ch === '\n') { await write('\r\n'); return line; }
        if (ch === '\x04') {
          if (line.length === 0) { await write('\r\n'); return null; }
          continue;
        }
        if (ch === '\x7f' || ch === '\b') {
          if (line.length > 0) { line = line.slice(0, -1); await write('\b \b'); }
          continue;
        }
        if (ch < ' ') continue;
        line += ch;
        await write(ch);
      }
      return line.length > 0 ? line : null;
    },
  };
};
