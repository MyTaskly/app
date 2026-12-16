const MAX_LINE_BYTES = 1_000_000;

/** Read this API's one-line SSE data events without assuming HTTP chunk boundaries. */
export async function* readSseData(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let parts: Uint8Array[] = [];
  let length = 0;
  let ended = false;

  function append(part: Uint8Array) {
    if (!part.length) return;
    length += part.length;
    if (length > MAX_LINE_BYTES) throw new Error('SSE event too large');
    parts.push(part);
  }

  function line(): string | undefined {
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const part of parts) {
      bytes.set(part, offset);
      offset += part.length;
    }
    parts = [];
    length = 0;
    const text = decoder.decode(bytes);
    return text.startsWith('data:') ? text.slice(5).trim() : undefined;
  }

  try {
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      const bytes = result.value;
      let start = 0;
      for (let i = 0; i < bytes.length; i++) {
        if (bytes[i] !== 10) continue;
        append(bytes.subarray(start, i));
        const data = line();
        if (data) yield data;
        start = i + 1;
      }
      append(bytes.subarray(start));
    }
    ended = true;
    if (length) {
      const data = line();
      if (data) yield data;
    }
  } finally {
    if (!ended) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
