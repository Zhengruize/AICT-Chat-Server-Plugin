export interface SseMessage {
  event: string;
  data: string;
}

/**
 * 逐事件解析 SSE 流（支持 data: 多行、event:、注释行、CRLF）。
 * 上游返回体通常是 ReadableStream<Uint8Array>。
 */
export async function* iterateSse(
  body: ReadableStream<Uint8Array>,
  onActivity?: () => void,
): AsyncGenerator<SseMessage> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let eventName = "";
  let dataLines: string[] = [];

  const flush = (): SseMessage | null => {
    if (dataLines.length === 0) {
      eventName = "";
      return null;
    }
    const msg: SseMessage = { event: eventName, data: dataLines.join("\n") };
    eventName = "";
    dataLines = [];
    return msg;
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (value) {
        onActivity?.();
        buffer += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buffer.indexOf("\n")) >= 0) {
          let line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 1);
          if (line.endsWith("\r")) line = line.slice(0, -1);
          if (line === "") {
            const msg = flush();
            if (msg) yield msg;
            continue;
          }
          if (line.startsWith(":")) continue;
          if (line.startsWith("data:")) {
            dataLines.push(line.slice(5).trimStart());
            continue;
          }
          if (line.startsWith("event:")) {
            eventName = line.slice(6).trim();
            continue;
          }
          if (line.startsWith("id:") || line.startsWith("retry:")) continue;
          // 某些上游不严格按 SSE，每行直接当作数据
          dataLines.push(line);
        }
      }
      if (done) break;
    }
    buffer += decoder.decode();
    if (buffer.trim().length > 0) {
      for (const rawLine of buffer.split(/\r?\n/)) {
        if (rawLine.startsWith("data:")) dataLines.push(rawLine.slice(5).trimStart());
      }
    }
    const last = flush();
    if (last) yield last;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  }
}

export function sseData(obj: unknown): string {
  return `data: ${JSON.stringify(obj)}\n\n`;
}
