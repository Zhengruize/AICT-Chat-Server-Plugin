import type {
  ClientAttachment,
  ClientMessage,
  NormalizedMessage,
  NormalizedToolCall,
  NormalizedToolRun,
} from "../types.ts";

function normalizeAttachmentsText(content: string, attachments: ClientAttachment[] | undefined): string {
  if (!Array.isArray(attachments) || attachments.length === 0) return content;
  let out = content || "";
  for (const a of attachments) {
    if (!a || String(a.type ?? "").toLowerCase() !== "text" || typeof a.text !== "string" || !a.text) continue;
    if (out) out += "\n\n";
    out += `<file name="${a.name || "file.txt"}">\n${a.text}\n</file>`;
  }
  return out;
}

export function normalizeToolCallsFromClient(raw: unknown): NormalizedToolCall[] {
  if (!Array.isArray(raw)) return [];
  const out: NormalizedToolCall[] = [];
  raw.forEach((c, idx) => {
    if (!c || typeof c !== "object") return;
    const co = c as Record<string, unknown>;
    const name = typeof co.name === "string" ? co.name : "";
    if (!name) return;
    const id = typeof co.id === "string" && co.id.trim() ? co.id : `call_${idx}`;
    const args =
      typeof co.arguments === "string"
        ? co.arguments
        : co.arguments !== undefined
          ? JSON.stringify(co.arguments)
          : "{}";
    out.push({ id, name, arguments: args || "{}" });
  });
  return out;
}

export function normalizeToolRunsFromClient(raw: unknown): NormalizedToolRun[] {
  if (!Array.isArray(raw)) return [];
  const out: NormalizedToolRun[] = [];
  raw.forEach((r, idx) => {
    if (!r || typeof r !== "object") return;
    const ro = r as Record<string, unknown>;
    const id = typeof ro.id === "string" && ro.id.trim() ? ro.id : `call_${idx}`;
    const resultText =
      typeof ro.resultText === "string"
        ? ro.resultText
        : typeof ro.result === "string"
          ? ro.result
          : "";
    out.push({
      id,
      name: typeof ro.name === "string" ? ro.name : "",
      arguments: typeof ro.arguments === "string" ? ro.arguments : "{}",
      status: typeof ro.status === "string" ? ro.status : "done",
      resultText,
      error: typeof ro.error === "string" ? ro.error : null,
    });
  });
  return out;
}

export function normalizeClientMessage(msg: ClientMessage): NormalizedMessage {
  const role = String(msg.role ?? "").toLowerCase() === "assistant" ? "assistant" : "user";
  const baseContent = typeof msg.content === "string" ? msg.content : "";
  const content = role === "user" ? normalizeAttachmentsText(baseContent, msg.attachments) : baseContent;
  return {
    id: typeof msg.id === "string" ? msg.id : "",
    role,
    content,
    reasoning: typeof msg.reasoning === "string" ? msg.reasoning : "",
    processText: typeof msg.processText === "string" ? msg.processText : "",
    toolCalls: normalizeToolCallsFromClient(msg.toolCalls),
    toolRuns: normalizeToolRunsFromClient(msg.toolRuns),
  };
}

export function normalizeClientMessages(messages: ClientMessage[] | undefined): NormalizedMessage[] {
  if (!Array.isArray(messages)) return [];
  return messages.filter((m) => m && typeof m === "object").map((m) => normalizeClientMessage(m));
}

/** 工具结果文本：与 AICT 内置协议一致，失败时给出可读错误。 */
export function toolResultText(run: NormalizedToolRun | undefined): string {
  if (!run) return "（无结果）";
  if (run.resultText && run.resultText.trim()) return run.resultText;
  if (run.error) return `工具执行失败：${run.error}`;
  return "（无结果）";
}

/** 将 AICT 消息转成 OpenAI Chat / Responses 的文本消息序列（不含 system）。 */
export function buildPlainTextTurns(messages: NormalizedMessage[]): Array<{ role: "user" | "assistant"; content: string }> {
  const out: Array<{ role: "user" | "assistant"; content: string }> = [];
  for (const m of messages) {
    if (m.role === "user") {
      if (m.content.trim()) out.push({ role: "user", content: m.content });
      continue;
    }
    if (m.toolCalls.length > 0) {
      const text = m.content || m.processText;
      if (text.trim()) out.push({ role: "assistant", content: text });
      continue;
    }
    if (m.content.trim()) out.push({ role: "assistant", content: m.content });
  }
  return out;
}
