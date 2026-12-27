import { test, expect } from 'vitest';
import { createLineInput } from '../src/host/line-input';

const streamOf = (chunks: string[]): ReadableStream<Uint8Array> => {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
};

const collector = () => {
  let echoed = '';
  return { echo: async (text: string) => { echoed += text; }, text: () => echoed };
};

test('readLine returns typed lines, echoing keys and the prompt', async () => {
  const out = collector();
  const input = createLineInput(streamOf(['ab', 'c\r', 'second\n']), out.echo);
  expect(await input.readLine('name? ')).toBe('abc');
  expect(await input.readLine()).toBe('second');
  expect(out.text()).toBe('name? abc\r\nsecond\r\n');
});

test('readLine applies backspace and skips escape sequences', async () => {
  const out = collector();
  const input = createLineInput(streamOf(['xyy\x7f\x1b[A\x1b[D\r']), out.echo);
  expect(await input.readLine()).toBe('xy');
});

test('a CRLF pair is one line break', async () => {
  const input = createLineInput(streamOf(['one\r\ntwo\r']), collector().echo);
  expect(await input.readLine()).toBe('one');
  expect(await input.readLine()).toBe('two');
});

test('end of input returns null, or the partial line when there is one', async () => {
  const input = createLineInput(streamOf(['tail']), collector().echo);
  expect(await input.readLine()).toBe('tail');
  expect(await input.readLine()).toBeNull();
  const empty = createLineInput(streamOf(['\x04']), collector().echo);
  expect(await empty.readLine()).toBeNull();
});

test('handles multi-byte characters split across chunks', async () => {
  const bytes = new TextEncoder().encode('é\n');
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes.slice(0, 1));
      controller.enqueue(bytes.slice(1));
      controller.close();
    },
  });
  expect(await createLineInput(stream, collector().echo).readLine()).toBe('é');
});
