import type { NormalizedMessage, NormalizedToolCall, NormalizedUsage, RelayEvent } from "../types.ts";
import type { UpstreamAdapter, UpstreamRequest } from "./types.ts";
import { extractErrorMessageFromObject, mergeParams, normalizeBaseUrl, safeParseArgs } from "./types.ts";
import { authFetchError, fetchStream, readSse } from "./http.ts";

type AnthropicBlock = Record<string, unknown>;

interface AnthropicMessage {
  role: "user" | "assistant";
  content: AnthropicBlock[];
}

function appendMessage(list: AnthropicMessage[], role: "user" | "assistant", blocks: AnthropicBlock[]): void {
  if (blocks.length === 0) return;
  const last = list[list.length - 1];
  if (last && last.role === role) {
    last.content.push(...blocks);
  } else {
    list.push({ role, content: blocks });
  }
}

export function buildAnthropicMessages(messages: NormalizedMessage[]): AnthropicMessage[] {
  const out: AnthropicMessage[] = [];
  for (const m of messages) {
    if (m.role === "user") {
      if (m.content.trim()) appendMessage(out, "user", [{ type: "text", text: m.content }]);
      continue;
    }
    const blocks: AnthropicBlock[] = [];
    const text = m.content || m.processText;
    if (text.trim()) blocks.push({ type: "text", text });
    for (const c of m.toolCalls) {
      blocks.push({
        type: "tool_use",
        id: c.id,
        name: c.name,
        input: safeParseArgs(c.arguments),
      });
    }
    appendMessage(out, "assistant", blocks);
    if (m.toolCalls.length > 0) {
      const resultBlocks: AnthropicBlock[] = [];
      m.toolCalls.forEach((c, idx) => {
        const run = m.toolRuns.find((r) => r.id && r.id === c.id) ?? m.toolRuns[idx];
        if (!run) return;
        const content = run.resultText && run.resultText.trim()
          ? run.resultText
          : run.error
            ? `工具执行失败：${run.error}`
            : "（无结果）";
        resultBlocks.push({
          type: "tool_result",
          tool_use_id: c.id,
          content,
          ...(run.status === "error" || run.error ? { is_error: true } : {}),
        });
      });
      if (resultBlocks.length > 0) appendMessage(out, "user", resultBlocks);
    }
  }
  return out;
}

function mapStopReason(reason: string | null | undefined): string {
  switch (reason) {
    case "end_turn":
    case "stop_sequence":
      return "stop";
    case "max_tokens":
      return "length";
    case "tool_use":
      return "tool_calls";
    case "refusal":
      return "content_filter";
    default:
      return reason || "stop";
  }
}

function anthropicUrl(baseUrl: string): string {
  const base = normalizeBaseUrl(baseUrl);
  if (base.endsWith("/messages")) return base;
  if (base.endsWith("/v1")) return `${base}/messages`;
  return `${base}/v1/messages`;
}

export const anthropicAdapter: UpstreamAdapter = {
  async *stream(req: UpstreamRequest, fetchImpl: typeof fetch): AsyncGenerator<RelayEvent> {
    const model = req.model;
    const protectedKeys = new Set(["model", "messages", "stream", "system", "tools", "max_tokens"]);
    const defaultMaxTokens = model.maxTokens ?? 4096;
    let body: Record<string, unknown> = {
      model: model.model,
      max_tokens: defaultMaxTokens,
      stream: true,
      messages: buildAnthropicMessages(req.messages),
    };
    if (req.systemPrompt && req.systemPrompt.trim()) body.system = req.systemPrompt;
    if (req.tools.length > 0) {
      body.tools = req.tools.map((t) => ({
        name: t.name,
        description: t.description || "",
        input_schema: t.parameters || { type: "object", properties: {} },
      }));
    }
    body = mergeParams(body, model.params, new Set(["model", "messages", "stream", "system", "tools"]));
    body = mergeParams(body, req.params, new Set(["model", "messages", "stream", "system", "tools"]));
    // max_tokens 允许 params 覆盖，但默认值来自配置
    if (typeof body.max_tokens !== "number" || body.max_tokens <= 0) body.max_tokens = defaultMaxTokens;
    void protectedKeys;

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "text/event-stream, application/json",
      "x-api-key": model.apiKey,
      "anthropic-version": "2023-06-01",
      ...(model.headers || {}),
    };

    let handle: Awaited<ReturnType<typeof fetchStream>> | null = null;
    try {
      handle = await fetchStream(req, fetchImpl, anthropicUrl(model.baseUrl), {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });

      const toolCalls = new Map<number, { id: string; name: string; args: string }>();
      let stopReason: string | null = null;
      let inputTokens = 0;
      let outputTokens = 0;
      let cachedTokens = 0;
      let finished = false;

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
        if (type === "error") {
          const errMsg = extractErrorMessageFromObject(obj) || "Anthropic 流式错误";
          yield { type: "error", message: errMsg };
          return;
        }
        if (type === "message_start") {
          const message = (obj.message ?? {}) as Record<string, unknown>;
          const usage = (message.usage ?? {}) as Record<string, unknown>;
          if (typeof usage.input_tokens === "number") inputTokens = usage.input_tokens;
          if (typeof usage.output_tokens === "number") outputTokens = usage.output_tokens;
          if (typeof usage.cache_read_input_tokens === "number") cachedTokens = usage.cache_read_input_tokens;
          continue;
        }
        if (type === "content_block_start") {
          const index = typeof obj.index === "number" ? obj.index : 0;
          const block = (obj.content_block ?? {}) as Record<string, unknown>;
          const blockType = String(block.type || "");
          if (blockType === "text" && typeof block.text === "string" && block.text) {
            yield { type: "text", delta: block.text };
          } else if (blockType === "thinking" && typeof block.thinking === "string" && block.thinking) {
            yield { type: "reasoning", delta: block.thinking };
          } else if (blockType === "tool_use") {
            toolCalls.set(index, {
              id: typeof block.id === "string" ? block.id : `call_${index}`,
              name: typeof block.name === "string" ? block.name : "",
              args: "",
            });
          }
          continue;
        }
        if (type === "content_block_delta") {
          const index = typeof obj.index === "number" ? obj.index : 0;
          const delta = (obj.delta ?? {}) as Record<string, unknown>;
          const deltaType = String(delta.type || "");
          if (deltaType === "text_delta" && typeof delta.text === "string" && delta.text) {
            yield { type: "text", delta: delta.text };
          } else if (deltaType === "thinking_delta" && typeof delta.thinking === "string" && delta.thinking) {
            yield { type: "reasoning", delta: delta.thinking };
          } else if (deltaType === "input_json_delta" && typeof delta.partial_json === "string") {
            const existing = toolCalls.get(index);
            if (existing) existing.args += delta.partial_json;
          }
          continue;
        }
        if (type === "message_delta") {
          const delta = (obj.delta ?? {}) as Record<string, unknown>;
          if (typeof delta.stop_reason === "string" && delta.stop_reason) stopReason = delta.stop_reason;
          const usage = (obj.usage ?? {}) as Record<string, unknown>;
          if (typeof usage.output_tokens === "number") outputTokens = usage.output_tokens;
          if (typeof usage.input_tokens === "number") inputTokens = usage.input_tokens;
          if (typeof usage.cache_read_input_tokens === "number") cachedTokens = usage.cache_read_input_tokens;
          continue;
        }
        if (type === "message_stop") {
          finished = true;
          break;
        }
      }
      void finished;

      const calls: NormalizedToolCall[] = [...toolCalls.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([index, c]) => ({
          id: c.id || `call_${index}`,
          name: c.name,
          arguments: c.args || "{}",
        }))
        .filter((c) => c.name);
      const promptTokens = inputTokens + cachedTokens;
      const totalTokens = promptTokens + outputTokens;
      if (promptTokens > 0 || outputTokens > 0) {
        const usage: NormalizedUsage = {
          promptTokens,
          completionTokens: outputTokens,
          totalTokens,
          reasoningTokens: 0,
          cachedTokens,
        };
        yield { type: "usage", usage };
      }
      if (calls.length > 0) {
        yield { type: "toolCalls", calls };
        yield { type: "done", finishReason: mapStopReason(stopReason || "tool_use") };
      } else {
        yield { type: "done", finishReason: mapStopReason(stopReason || "end_turn") };
      }
    } catch (e) {
      yield { type: "error", message: authFetchError(e) };
    } finally {
      handle?.clear();
    }
  },
};

export function anthropicPreviewMessages(messages: NormalizedMessage[]): AnthropicMessage[] {
  return buildAnthropicMessages(messages);
}

export function anthropicToPlainAssistantText(messages: NormalizedMessage[]): string {
  return messages
    .filter((m) => m.role === "assistant")
    .map((m) => m.content || m.processText)
    .join("\n\n");
}
