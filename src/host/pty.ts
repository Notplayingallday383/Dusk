// Host-side PTY emulation.
//
// A Pty is a "pseudo terminal" — a bidirectional byte stream with line
// discipline (cooked mode echoes input + handles ^C/^D, raw mode passes
// bytes through). cols/rows track terminal size; resize emits SIGWINCH.

export interface PtyOptions {
  cols?: number;
  rows?: number;
}

export interface PtyDebugEvent {
  event: string;
  pid: number;
  detail?: Record<string, unknown>;
}

export interface PtyHooks {
  onSlaveStdin?: (bytes: Uint8Array) => void;
  onSignal?: (sig: string) => void;
  onSigwinch?: (cols: number, rows: number) => void;
  onHistory?: (direction: 'previous' | 'next') => string | undefined;
}

export interface Pty {
  pid: number;
  cols: number;
  rows: number;
  rawMode: boolean;
  // Master side: host code reads/writes via these.
  masterWrite(bytes: Uint8Array): void;
  onMasterData(cb: (bytes: Uint8Array) => void): void;
  // Slave side: engine code reads/writes via these (typically wired through
  // stdio streams in the engine).
  slaveWrite(bytes: Uint8Array): void;
  // Resize triggers SIGWINCH on the foreground process group.
  resize(cols: number, rows: number): void;
  setRawMode(raw: boolean): void;
  setHistory(handler?: (direction: 'previous' | 'next') => string | undefined): void;
  close(): void;
}

class LineDiscipline {
  private buffer = '';

  private cursor = 0;

  private escape = '';

  private render(onEcho: (bytes: Uint8Array) => void, erasePrevious = false): void {
    const tail = this.buffer.length - this.cursor;
    const moveLeft = this.cursor > 0 ? `\x1b[${this.cursor}D` : '';
    const moveBack = tail > 0 ? `\x1b[${tail}D` : '';
    if (erasePrevious) {
      onEcho(new TextEncoder().encode(`\x1b[${this.cursor + 1}D${this.buffer} \x1b[${tail + 1}D`));
      return;
    }
    onEcho(new TextEncoder().encode(`${this.buffer}${moveBack}${moveLeft}`));
  }

  // Process input from master toward slave.
  // In cooked mode: handle ^C/^D, echo printable, buffer until \r/\n, emit line.
  // In raw mode: pass through unchanged.
  processInput(input: Uint8Array, raw: boolean, onEcho: (bytes: Uint8Array) => void, onLine: (bytes: Uint8Array) => void, onSignal: (sig: string) => void, onHistory?: (direction: 'previous' | 'next') => string | undefined): void {
    if (raw) {
      onLine(input);
      return;
    }
    let str = this.escape;
    this.escape = '';
    for (let i = 0; i < input.length; i++) str += String.fromCharCode(input[i]!);
    for (let index = 0; index < str.length; index++) {
      const c = str[index]!;
      const code = c.charCodeAt(0);
      if (code === 27 || this.escape.length > 0) {
        this.escape += c;
        if (this.escape === '\x1b' || (this.escape.length < 3 && this.escape.startsWith('\x1b['))) continue;
        if (this.escape === '\x1b[D') { if (this.cursor > 0) this.cursor--; this.escape = ''; continue; }
        if (this.escape === '\x1b[C') { if (this.cursor < this.buffer.length) this.cursor++; this.escape = ''; continue; }
        if (this.escape === '\x1b[A' || this.escape === '\x1b[B') {
          const replacement = onHistory?.(this.escape === '\x1b[A' ? 'previous' : 'next');
          if (replacement !== undefined) {
            this.buffer = replacement;
            this.cursor = replacement.length;
            this.render(onEcho);
          }
          this.escape = '';
          continue;
        }
        this.escape = '';
        continue;
      }
      if (code === 3) { const hadInput = this.buffer.length > 0; onSignal('SIGINT'); this.buffer = ''; this.cursor = 0; if (hadInput) onEcho(new TextEncoder().encode('^C\r\n')); continue; } // ^C
      if (code === 4) {                                         // ^D
        if (this.buffer.length === 0) { onLine(new Uint8Array(0)); }
        else { onLine(new TextEncoder().encode(this.buffer)); this.buffer = ''; this.cursor = 0; }
        continue;
      }
      if (code === 28) { onSignal('SIGQUIT'); continue; }     // ^\
      if (code === 26) { onSignal('SIGTSTP'); continue; }     // ^Z
      if (code === 127 || code === 8) {                       // backspace / DEL
        if (this.cursor > 0) {
          this.buffer = this.buffer.slice(0, this.cursor - 1) + this.buffer.slice(this.cursor);
          this.cursor--;
          this.render(onEcho, true);
        }
        continue;
      }
      if (code === 13 || code === 10) {                        // \r or \n
        this.buffer += '\n';
        onEcho(new Uint8Array([13, 10]));
        onLine(new TextEncoder().encode(this.buffer));
        this.buffer = '';
        this.cursor = 0;
        continue;
      }
      this.buffer = this.buffer.slice(0, this.cursor) + c + this.buffer.slice(this.cursor);
      this.cursor++;
      onEcho(new TextEncoder().encode(c));
    }
  }

  // Process output from slave toward master.
  // In cooked mode: expand \n → \r\n (ONLCR) unless already preceded by \r.
  // In raw mode: pass through unchanged.
  processOutput(bytes: Uint8Array, raw: boolean): Uint8Array {
    if (raw) return bytes;
    let extra = 0;
    for (let i = 0; i < bytes.length; i++) {
      if (bytes[i] === 0x0a && (i === 0 || bytes[i - 1] !== 0x0d)) extra++;
    }
    if (extra === 0) return bytes;
    const out = new Uint8Array(bytes.length + extra);
    let j = 0;
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i]!;
      if (b === 0x0a && (i === 0 || bytes[i - 1] !== 0x0d)) {
        out[j++] = 0x0d;
      }
      out[j++] = b;
    }
    return out;
  }
}

export const createPty = (pid: number, opts: PtyOptions = {}, hooks: PtyHooks = {}, debug?: (event: PtyDebugEvent) => void): Pty => {
  let cols = opts.cols ?? 80;
  let rows = opts.rows ?? 24;
  let rawMode = false;
  let masterDataCb: ((b: Uint8Array) => void) | null = null;
  const pendingMasterData: Uint8Array[] = [];
  let historyHandler = hooks.onHistory;
  const onSlaveStdin = hooks.onSlaveStdin ?? ((_b: Uint8Array): void => { /* drop */ });
  const onSignalHook = hooks.onSignal ?? ((_s: string): void => { /* drop */ });
  const onSigwinchHook = hooks.onSigwinch ?? ((_c: number, _r: number): void => { /* drop */ });
  const discipline = new LineDiscipline();
  let closed = false;

  return {
    pid,
    get cols() { return cols; },
    get rows() { return rows; },
    get rawMode() { return rawMode; },
    masterWrite(bytes) {
      if (closed) return;
      try { debug?.({ event: 'master-write', pid, detail: { bytes: bytes.byteLength, rawMode } }); } catch { /* diagnostics only */ }
      discipline.processInput(
        bytes,
        rawMode,
        (echo) => masterDataCb?.(echo),
        (line) => onSlaveStdin(line),
         (sig) => onSignalHook(sig),
          historyHandler,
      );
    },
    onMasterData(cb) {
      masterDataCb = cb;
      while (pendingMasterData.length) cb(pendingMasterData.shift()!);
    },
    slaveWrite(bytes) {
      if (closed) return;
      try { debug?.({ event: 'slave-write', pid, detail: { bytes: bytes.byteLength, rawMode } }); } catch { /* diagnostics only */ }
      const transformed = discipline.processOutput(bytes, rawMode);
      if (masterDataCb) masterDataCb(transformed);
      else pendingMasterData.push(transformed);
    },
    resize(newCols, newRows) {
      cols = newCols;
      rows = newRows;
      onSigwinchHook(cols, rows);
    },
    setRawMode(raw) {
      rawMode = raw;
    },
    setHistory(handler) {
      historyHandler = handler;
    },
    close() {
      closed = true;
    },
  };
};

export interface PtyManager {
  attach(pid: number, opts?: PtyOptions, hooks?: PtyHooks): Pty;
  get(pid: number): Pty | undefined;
  detach(pid: number): void;
  resize(pid: number, cols: number, rows: number): void;
}

export const createPtyManager = (debug?: (event: PtyDebugEvent) => void): PtyManager => {
  const ptys = new Map<number, Pty>();
  return {
    attach(pid, opts, hooks) {
      if (ptys.has(pid)) return ptys.get(pid)!;
      const pty = createPty(pid, opts, hooks, debug);
      try { debug?.({ event: 'attach', pid, detail: { cols: pty.cols, rows: pty.rows } }); } catch { /* diagnostics only */ }
      ptys.set(pid, pty);
      return pty;
    },
    get(pid) { return ptys.get(pid); },
    detach(pid) {
      const p = ptys.get(pid);
      if (p) { p.close(); ptys.delete(pid); }
      try { debug?.({ event: 'detach', pid }); } catch { /* diagnostics only */ }
    },
    resize(pid, cols, rows) {
      const p = ptys.get(pid);
      if (p) p.resize(cols, rows);
    },
  };
};
