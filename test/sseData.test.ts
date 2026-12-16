import { TextDecoder, TextEncoder } from 'node:util';
import { ReadableStream } from 'node:stream/web';
import { readSseData } from '../src/utils/sseData';

beforeAll(() => { globalThis.TextDecoder = TextDecoder as unknown as typeof globalThis.TextDecoder; });

test('assembles UTF-8 words and JSON across arbitrary boundaries, including the final frame', async () => {
  const text = ': heartbeat\r\ndata: {"delta":"Già 👋"}\r\n\r\ndata: {"delta":"done"}';
  const bytes = new TextEncoder().encode(text);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const b of bytes) controller.enqueue(Uint8Array.of(b));
      controller.close();
    },
  });
  const data: unknown[] = [];
  for await (const line of readSseData(stream as unknown as globalThis.ReadableStream<Uint8Array>)) {
    data.push(JSON.parse(line));
  }
  expect(data).toEqual([{ delta: 'Già 👋' }, { delta: 'done' }]);
  expect(stream.locked).toBe(false);
});

test('cancels and releases the stream if the consumer stops early', async () => {
  const cancel = jest.fn();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode('data: {"a":1}\n\n')); }, cancel,
  });
  for await (const line of readSseData(stream as unknown as globalThis.ReadableStream<Uint8Array>)) {
    expect(line).toBe('{"a":1}');
    break;
  }
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(stream.locked).toBe(false);
});
