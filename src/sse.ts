import { readStreamChunk } from "./retry.js";

function parseSseEvent(chunk: string) {
  let event = "message";
  const data: string[] = [];
  for (const line of chunk.split(/\r?\n/)) {
    if (!line || line.startsWith(":")) continue;
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
  }
  return { event, data: data.join("\n") };
}

function nextSseChunk(buffer: string) {
  const unix = buffer.indexOf("\n\n");
  const dos = buffer.indexOf("\r\n\r\n");
  if (unix === -1 && dos === -1) return undefined;
  if (dos !== -1 && (unix === -1 || dos < unix)) {
    return { chunk: buffer.slice(0, dos), rest: buffer.slice(dos + 4) };
  }
  return { chunk: buffer.slice(0, unix), rest: buffer.slice(unix + 2) };
}

// Shared generator adapted from xifan2333/pi-anyrouter@ec663a49075b90f9f1ed49866f9d35cb27cb378e.
export async function* iterateSseEvents(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      const { value, done } = await readStreamChunk(reader);
      buffer += decoder.decode(value, { stream: !done });

      for (let frame = nextSseChunk(buffer); frame; frame = nextSseChunk(buffer)) {
        buffer = frame.rest;
        const event = parseSseEvent(frame.chunk);
        if (event.data) yield event;
      }
      if (done) break;
    }

    // Preserve AnyRouter's tolerance for a final frame without a blank line.
    const tail = buffer.trim();
    if (tail) {
      const event = parseSseEvent(tail);
      if (event.data) yield event;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
