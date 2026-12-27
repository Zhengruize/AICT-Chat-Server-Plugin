import type { ServerResponse } from "node:http";
import type {
  NormalizedMessage,
  NormalizedUsage,
  RelayEvent,
  ToolDef,
  TurnRequestBody,
} from "../types.ts";
import { ModelNotFoundError, resolveModel } from "../config.ts";
import { HttpError } from "../errors.ts";
import {
  openAiCompatChunk,
  openAiCompatUsageChunk,
} from "../upstream/openaiChat.ts";
import type { RelayEngine } from "../relay/turns.ts";

interface OpenAiCompatRequest {
  model?: string;
  messages?: Array<Record<string, unknown>>;
  stream?: boolean;
  tools?: unknown[];
  [key: string]: unknown;
}

function extractTextContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (typeof part === "string") parts.push(part);
      else if (part && typeof part === "object") {
        const po = part as Record<string, unknown>;
        if (typeof po.text === "string") parts.push(po.text);
        else if (typeof po.content === "string") parts.push(po.content);
      }
    }
    return parts.join("\n");
  }
  return "";
}

function convertCompatMessages(raw: unknown[]): { systemPrompt: string; messages: NormalizedMessage[] } {
  const systems: string[] = [];
  const messages: NormalizedMessage[] = [];
  raw.forEach((m, idx) => {
    if (!m || typeof m !== "object") return;
    const mo = m as Record<string, unknown>;
    const role = String(mo.role ?? "user").toLowerCase();
    const text = extractTextContent(mo.content);
    if (role === "system" || role === "developer") {
      if (text.trim()) systems.push(text);
      return;
    }
    if (role === "user" || role === "assistant") {
      messages.push({
        id: `compat_${idx}`,
        role,
        content: text,
        reasoning: "",
        processText: "",
        toolCalls: [],
        toolRuns: [],
      });
    }
  });
  return { systemPrompt: systems.join("\n\n"), messages };
}

function convertCompatTools(raw: unknown[]): ToolDef[] {
  const out: ToolDef[] = [];
  for (const t of raw) {
    if (!t || typeof t !== "object") continue;
    const to = t as Record<string, unknown>;
    const fn = (to.function ?? to) as Record<string, unknown>;
    if (typeof fn.name !== "string" || !fn.name) continue;
    out.push({
      name: fn.name,
      description: typeof fn.description === "string" ? fn.description : "",
      parameters:
        fn.parameters && typeof fn.parameters === "object"
          ? (fn.parameters as Record<string, unknown>)
          : { type: "object", properties: {} },
    });
  }
  return out;
}

function compactUsage(u: NormalizedUsage): Record<string, unknown> {
  return {
    prompt_tokens: u.promptTokens,
    completion_tokens: u.completionTokens,
    total_tokens: u.totalTokens,
    completion_tokens_details: { reasoning_tokens: u.reasoningTokens },
    prompt_tokens_details: { cached_tokens: u.cachedTokens },
  };
}

/**
 * OpenAI 兼容的 /chat/completions：无状态转发，供 AICT 自动摘要等绕过自定义协议的请求使用。
 * 不落库、不产生会话/轮次；支持 stream true/false。
 */
export async function handleChatCompletions(
  engine: RelayEngine,
  body: OpenAiCompatRequest,
  res: ServerResponse,
): Promise<void> {
  let resolved: ReturnType<typeof resolveModel>;
  try {
    resolved = resolveModel(engine.config, typeof body.model === "string" ? body.model : undefined);
  } catch (e) {
    if (e instanceof ModelNotFoundError) throw new HttpError(404, e.message, "model_not_found");
    throw e;
  }
  const rawMessages = Array.isArray(body.messages) ? body.messages : [];
  if (rawMessages.length === 0) throw new HttpError(400, "缺少 messages", "invalid_request");
  const { systemPrompt, messages } = convertCompatMessages(rawMessages);
  const tools = Array.isArray(body.tools) ? convertCompatTools(body.tools) : [];
  const params: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(body)) {
    if (["model", "messages", "stream", "stream_options", "tools"].includes(k)) continue;
    params[k] = v;
  }
  const stream = body.stream === true;
  const controller = new AbortController();

  if (!stream) {
    let text = "";
    let reasoning = "";
    let usage: NormalizedUsage | null = null;
    let finishReason = "stop";
    let errorMessage: string | null = null;
    for await (const ev of engine.adapterStream(resolved, {
      systemPrompt,
      messages,
      tools,
      params,
      signal: controller.signal,
    })) {
      if (ev.type === "text") text += ev.delta;
      else if (ev.type === "reasoning") reasoning += ev.delta;
      else if (ev.type === "usage") usage = ev.usage;
      else if (ev.type === "done") finishReason = ev.finishReason;
      else if (ev.type === "error") {
        errorMessage = ev.message;
        break;
      }
    }
    if (errorMessage) throw new HttpError(502, errorMessage, "upstream_error");
    const message: Record<string, unknown> = { role: "assistant", content: text };
    if (reasoning) message.reasoning_content = reasoning;
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(
      JSON.stringify({
        id: "chatcmpl-relay",
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: resolved.model.model,
        choices: [{ index: 0, message, finish_reason: finishReason }],
        ...(usage ? { usage: compactUsage(usage) } : {}),
      }),
    );
    return;
  }

  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders?.();
  let closed = false;
  const heartbeat = setInterval(() => {
    if (closed) return;
    try {
      res.write(": ping\n\n");
    } catch {
      /* ignore */
    }
  }, Math.max(1000, engine.config.server.sseHeartbeatMs));
  heartbeat.unref?.();
  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    try {
      if (!res.writableEnded) res.end();
    } catch {
      /* ignore */
    }
  };
  res.on("close", () => {
    if (!controller.signal.aborted) controller.abort(new Error("客户端断开"));
    close();
  });
  res.on("error", close);

  const write = (text: string) => {
    if (closed) return;
    try {
      res.write(text);
    } catch {
      close();
    }
  };

  let finishReason = "stop";
  let usage: NormalizedUsage | null = null;
  let errorMessage: string | null = null;
  try {
    for await (const ev of engine.adapterStream(resolved, {
      systemPrompt,
      messages,
      tools,
      params,
      signal: controller.signal,
    })) {
      if (closed) break;
      if (ev.type === "text") {
        write(openAiCompatChunk(resolved.model.model, { content: ev.delta }));
      } else if (ev.type === "reasoning") {
        write(openAiCompatChunk(resolved.model.model, { reasoning_content: ev.delta }));
      } else if (ev.type === "usage") {
        usage = ev.usage;
      } else if (ev.type === "done") {
        finishReason = ev.finishReason;
        break;
      } else if (ev.type === "error") {
        errorMessage = ev.message;
        break;
      }
    }
    if (!closed) {
      if (errorMessage) {
        write(`data: ${JSON.stringify({ error: { message: errorMessage, type: "upstream_error" } })}\n\n`);
      } else {
        write(openAiCompatChunk(resolved.model.model, {}, finishReason));
        if (usage) write(openAiCompatUsageChunk(resolved.model.model, usage));
        write("data: [DONE]\n\n");
      }
    }
  } catch (e) {
    if (!closed) {
      write(
        `data: ${JSON.stringify({ error: { message: (e as Error).message || "中转错误", type: "relay_error" } })}\n\n`,
      );
    }
  } finally {
    close();
  }
}

export function normalizeCompatBody(body: unknown): TurnRequestBody {
  // 仅用于类型复用（非必需）
  return body as TurnRequestBody;
}

export function compatEventsToText(events: RelayEvent[]): string {
  return events
    .filter((e): e is Extract<RelayEvent, { type: "text" }> => e.type === "text")
    .map((e) => e.delta)
    .join("");
}
