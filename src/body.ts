export function oversizedLength(length: string | null): boolean {
  return length !== null && Number(length) > 65536;
}

export async function boundedBody(body: ReadableStream<Uint8Array> | null): Promise<Uint8Array | undefined> {
  if (body === null) return new Uint8Array();
  const reader = body.getReader({ mode: "byob" });
  const buffer = new Uint8Array(65537);
  let size = 0;
  try {
    while (size <= 65536) {
      const { done, value } = await reader.read(new Uint8Array(buffer.length - size));
      if (done) return buffer.slice(0, size);
      buffer.set(value, size);
      size += value.length;
    }
    void reader.cancel().catch(() => undefined);
    return undefined;
  } finally {
    reader.releaseLock();
  }
}

/** Reads a body up to a limit and returns undefined once it is exceeded, without buffering past the limit. */
export async function readLimited(body: ReadableStream<Uint8Array> | null, limit: number): Promise<Uint8Array | undefined> {
  if (body === null) return new Uint8Array();
  const reader = body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) {
        void reader.cancel().catch(() => undefined);
        return undefined;
      }
      parts.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
