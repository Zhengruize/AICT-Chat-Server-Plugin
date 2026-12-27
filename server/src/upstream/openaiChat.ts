import type { NormalizedMessage, NormalizedToolCall, RelayEvent } from "../types.ts";
import type { UpstreamAdapter, UpstreamRequest } from "./types.ts";
import {
  extractErrorMessageFromObject,
  mergeParams,
  normalizeBaseUrl,
  normalizeOpenAiUsage,
  toWireUsage,
} from "./types.ts";
import { authFetchError, fetchStream, readSse } from "./http.ts";

interface OpenAiMessage {
  role: string;
  content?: string | null;
  tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>;
  tool_call_id?: string;
}

export function buildOpenAiMessages(systemPrompt: string, messages: NormalizedMessage[]): OpenAiMessage[] {
  const out: OpenAiMessage[] = [];
  if (systemPrompt && systemPrompt.trim()) {
    out.push({ role: "system", content: systemPrompt });
  }
  for (const m of messages) {
    if (m.role === "user") {
      if (m.content.trim()) out.push({ role: "user", content: m.content });
      continue;
    }
    if (m.toolCalls.length > 0) {
      const calls = m.toolCalls.map((c, idx) => ({
        id: c.id || `call_${idx}`,
        type: "function" as const,
        function: { name: c.name, arguments: c.arguments || "{}" },
      }));
      const text = m.content || m.processText;
      out.push({
        role: "assistant",
        content: text && text.trim() ? text : null,
        tool_calls: calls,
      });
      m.toolCalls.forEach((c, idx) => {
        const run = m.toolRuns.find((r) => r.id && r.id === c.id) ?? m.toolRuns[idx];
        if (!run) return;
        const content =
          run.resultText && run.resultText.trim()
            ? run.resultText
            : run.error
              ? `工具执行失败：${run.error}`
              : "（无结果）";
        out.push({ role: "tool", tool_call_id: c.id || `call_${idx}`, content });
      });
      continue;
    }
    const text = m.content || m.processText;
    if (text.trim()) out.push({ role: "assistant", content: text });
  }
  return out;
}

export const openaiChatAdapter: UpstreamAdapter = {
  async *stream(req: UpstreamRequest, fetchImpl: typeof fetch): AsyncGenerator<RelayEvent> {
    const model = req.model;
    const base = normalizeBaseUrl(model.baseUrl);
    const url = `${base}/chat/completions`;
    const protectedKeys = new Set(["model", "messages", "stream", "stream_options", "tools", "system"]);
    let body: Record<string, unknown> = {
      model: model.model,
      messages: buildOpenAiMessages(req.systemPrompt, req.messages),
      stream: true,
      stream_options: { include_usage: true },
    };
    if (req.tools.length > 0) {
      body.tools = req.tools.map((t) => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description || "",
          parameters: t.parameters || { type: "object", properties: {} },
        },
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
      const toolCalls = new Map<number, { id: string; name: string; args: string }>();
      let finishReason: string | null = null;
      let usageSent = false;

      for await (const msg of readSse(handle.resp, handle.armIdle)) {
        const data = msg.data.trim();
        if (!data) continue;
        if (data === "[DONE]") break;
        let obj: Record<string, unknown>;
        try {
          obj = JSON.parse(data) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (obj.error) {
          const errMsg = extractErrorMessageFromObject(obj) || "上游返回错误";
          yield { type: "error", message: errMsg };
          return;
        }
        if (obj.usage) {
          const usage = normalizeOpenAiUsage(obj.usage);
          if (usage) {
            usageSent = true;
            yield { type: "usage", usage };
          }
        }
        const choices = Array.isArray(obj.choices) ? (obj.choices as Array<Record<string, unknown>>) : [];
        for (const choice of choices) {
          const delta = (choice.delta ?? {}) as Record<string, unknown>;
          const text = delta.content;
          if (typeof text === "string" && text) yield { type: "text", delta: text };
          const reasoning = delta.reasoning_content ?? delta.reasoning ?? delta.thinking;
          if (typeof reasoning === "string" && reasoning) yield { type: "reasoning", delta: reasoning };
          const rawCalls = delta.tool_calls;
          if (Array.isArray(rawCalls)) {
            for (const rawCall of rawCalls) {
              if (!rawCall || typeof rawCall !== "object") continue;
              const tc = rawCall as Record<string, unknown>;
              const idx = typeof tc.index === "number" ? tc.index : toolCalls.size;
              const existing = toolCalls.get(idx) ?? { id: "", name: "", args: "" };
              const fn = (tc.function ?? {}) as Record<string, unknown>;
              if (typeof tc.id === "string" && tc.id) existing.id = tc.id;
              if (typeof fn.name === "string" && fn.name) existing.name += fn.name;
              if (typeof fn.arguments === "string") existing.args += fn.arguments;
              toolCalls.set(idx, existing);
            }
          }
          if (typeof choice.finish_reason === "string" && choice.finish_reason) {
            finishReason = choice.finish_reason;
          }
        }
      }
      void usageSent;

      const calls: NormalizedToolCall[] = [...toolCalls.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([idx, c]) => ({
          id: c.id || `call_${idx}`,
          name: c.name,
          arguments: c.args || "{}",
        }))
        .filter((c) => c.name);
      if (calls.length > 0) {
        yield { type: "toolCalls", calls };
        yield { type: "done", finishReason: finishReason || "tool_calls" };
      } else {
        yield { type: "done", finishReason: finishReason || "stop" };
      }
    } catch (e) {
      yield { type: "error", message: authFetchError(e) };
    } finally {
      handle?.clear();
    }
  },
};

export function openAiCompatChunk(model: string, delta: Record<string, unknown>, finishReason: string | null = null): string {
  const payload = {
    id: "chatcmpl-relay",
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
  return `data: ${JSON.stringify(payload)}\n\n`;
}

export function openAiCompatUsageChunk(model: string, usage: Parameters<typeof toWireUsage>[0]): string {
  const payload = {
    id: "chatcmpl-relay",
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [],
    usage: {
      prompt_tokens: usage.promptTokens,
      completion_tokens: usage.completionTokens,
      total_tokens: usage.totalTokens,
      completion_tokens_details: { reasoning_tokens: usage.reasoningTokens },
      prompt_tokens_details: { cached_tokens: usage.cachedTokens },
    },
  };
  return `data: ${JSON.stringify(payload)}\n\n`;
}
