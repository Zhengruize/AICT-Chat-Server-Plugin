import type { NormalizedToolCall, NormalizedUsage, RelayEvent } from "../types.ts";
import type { UpstreamAdapter, UpstreamRequest } from "./types.ts";
import { extractErrorMessageFromObject, mergeParams, normalizeBaseUrl, normalizeOpenAiUsage } from "./types.ts";
import { authFetchError, fetchStream, readSse } from "./http.ts";

export function buildResponsesInput(messages: UpstreamRequest["messages"]): Array<Record<string, unknown>> {
  const items: Array<Record<string, unknown>> = [];
  for (const m of messages) {
    if (m.role === "user") {
      if (m.content.trim()) items.push({ role: "user", content: m.content });
      continue;
    }
    const text = m.content || m.processText;
    if (text.trim()) items.push({ role: "assistant", content: text });
    if (m.toolCalls.length > 0) {
      m.toolCalls.forEach((c, idx) => {
        const callId = c.id || `call_${idx}`;
        items.push({ type: "function_call", call_id: callId, name: c.name, arguments: c.arguments || "{}" });
        const run = m.toolRuns.find((r) => r.id && r.id === c.id) ?? m.toolRuns[idx];
        if (run) {
          const output = run.resultText && run.resultText.trim()
            ? run.resultText
            : run.error
              ? `工具执行失败：${run.error}`
              : "（无结果）";
          items.push({ type: "function_call_output", call_id: callId, output });
        }
      });
    }
  }
  return items;
}

export const openaiResponsesAdapter: UpstreamAdapter = {
  async *stream(req: UpstreamRequest, fetchImpl: typeof fetch): AsyncGenerator<RelayEvent> {
    const model = req.model;
    const base = normalizeBaseUrl(model.baseUrl);
    const url = `${base}/responses`;
    const protectedKeys = new Set(["model", "input", "stream", "instructions", "tools"]);
    let body: Record<string, unknown> = {
      model: model.model,
      input: buildResponsesInput(req.messages),
      stream: true,
    };
    if (req.systemPrompt && req.systemPrompt.trim()) body.instructions = req.systemPrompt;
    if (req.tools.length > 0) {
      body.tools = req.tools.map((t) => ({
        type: "function",
        name: t.name,
        description: t.description || "",
        parameters: t.parameters || { type: "object", properties: {} },
      }));
    }
    body = mergeParams(body, model.params, protectedKeys);
    body = mergeParams(body, req.params, protectedKeys);

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "text/event-stream, application/json",
      Authorization: `Bearer ${model.apiKey}`,
      ...(model.headers || {}),
    };

    let handle: Awaited<ReturnType<typeof fetchStream>> | null = null;
    try {
      handle = await fetchStream(req, fetchImpl, url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
      const calls = new Map<string, { id: string; name: string; args: string }>();
      let usage: NormalizedUsage | null = null;

      for await (const msg of readSse(handle.resp, handle.armIdle)) {
        const data = msg.data.trim();
        if (!data) continue;
        let obj: Record<string, unknown>;
        try {
          obj = JSON.parse(data) as Record<string, unknown>;
        } catch {
          continue;
        }
        const type = String(obj.type || msg.event || "");
        if (type === "response.output_text.delta") {
          if (typeof obj.delta === "string" && obj.delta) yield { type: "text", delta: obj.delta };
          continue;
        }
        if (type === "response.reasoning_summary_text.delta" || type === "response.reasoning_text.delta") {
          if (typeof obj.delta === "string" && obj.delta) yield { type: "reasoning", delta: obj.delta };
          continue;
        }
        if (type === "response.output_item.added") {
          const item = (obj.item ?? {}) as Record<string, unknown>;
          if (item.type === "function_call") {
            const key = String(item.id || item.call_id || "");
            if (key) {
              calls.set(key, {
                id: String(item.call_id || item.id || key),
                name: String(item.name || ""),
                args: "",
              });
            }
          }
          continue;
        }
        if (type === "response.function_call_arguments.delta") {
          const key = String(obj.item_id || "");
          const existing = calls.get(key);
          if (existing && typeof obj.delta === "string") existing.args += obj.delta;
          continue;
        }
        if (type === "response.completed") {
          const response = (obj.response ?? {}) as Record<string, unknown>;
          if (response.usage) usage = normalizeOpenAiUsage(response.usage);
          break;
        }
        if (type === "response.failed" || type === "error") {
          const response = (obj.response ?? obj) as Record<string, unknown>;
          const errMsg =
            extractErrorMessageFromObject(response) ||
            extractErrorMessageFromObject(obj) ||
            "Responses API 流式错误";
          yield { type: "error", message: errMsg };
          return;
        }
      }

      const toolCalls: NormalizedToolCall[] = [...calls.values()]
        .map((c, idx) => ({
          id: c.id || `call_${idx}`,
          name: c.name,
          arguments: c.args || "{}",
        }))
        .filter((c) => c.name);
      if (usage) yield { type: "usage", usage };
      if (toolCalls.length > 0) {
        yield { type: "toolCalls", calls: toolCalls };
        yield { type: "done", finishReason: "tool_calls" };
      } else {
        yield { type: "done", finishReason: "stop" };
      }
    } catch (e) {
      yield { type: "error", message: authFetchError(e) };
    } finally {
      handle?.clear();
    }
  },
};
