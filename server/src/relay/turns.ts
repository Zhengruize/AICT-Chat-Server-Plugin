import type { ServerResponse } from "node:http";
import type {
  NormalizedToolCall,
  NormalizedUsage,
  RelayEvent,
  RelayConfig,
  TurnRequestBody,
} from "../types.ts";
import { ModelNotFoundError, resolveModel } from "../config.ts";
import { HttpError } from "../errors.ts";
import { normalizeClientMessages, normalizeToolCallsFromClient } from "../upstream/normalize.ts";
import { toAictUsage, toWireUsage } from "../upstream/types.ts";
import { adapterForProtocol } from "../upstream/index.ts";
import { EventBus } from "./events.ts";
import { buildUpstreamMessages } from "./context.ts";
import type { Store, ConversationRow } from "../store.ts";

export interface EngineOptions {
  store: Store;
  config: RelayConfig;
  bus: EventBus;
  fetchImpl?: typeof fetch;
}

const TITLE_MARKER = "会话标题生成器";

function safeJsonParseArgs(raw: string | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw);
    if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    /* ignore */
  }
  return {};
}

function prepareSse(res: ServerResponse, heartbeatMs: number): {
  write: (text: string) => boolean;
  close: () => void;
  onClose: (fn: () => void) => void;
  isClosed: () => boolean;
} {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders?.();
  let closed = false;
  const closeHandlers: Array<() => void> = [];
  const heartbeat = setInterval(() => {
    if (closed) return;
    try {
      res.write(": ping\n\n");
    } catch {
      /* ignore */
    }
  }, Math.max(1000, heartbeatMs));
  heartbeat.unref?.();
  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    for (const fn of closeHandlers.splice(0)) {
      try {
        fn();
      } catch {
        /* ignore */
      }
    }
    try {
      if (!res.writableEnded) res.end();
    } catch {
      /* ignore */
    }
  };
  const onClose = (fn: () => void) => {
    if (closed) fn();
    else closeHandlers.push(fn);
  };
  res.on("close", () => close());
  res.on("error", () => close());
  return {
    write: (text: string) => {
      if (closed) return false;
      try {
        res.write(text);
        return true;
      } catch {
        close();
        return false;
      }
    },
    close,
    onClose,
    isClosed: () => closed,
  };
}

export class RelayEngine {
  store: Store;
  config: RelayConfig;
  bus: EventBus;
  fetchImpl: typeof fetch;

  constructor(opts: EngineOptions) {
    this.store = opts.store;
    this.config = opts.config;
    this.bus = opts.bus;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  private validateChatBody(body: TurnRequestBody): {
    conversationId: string;
    turnId: string;
    requestId: string;
    round: number;
    messages: unknown[];
  } {
    const conversationId = String(body.conversationId ?? "").trim();
    const turnId = String(body.turnId ?? "").trim();
    if (!conversationId) throw new HttpError(400, "缺少 conversationId", "invalid_request");
    if (!turnId) throw new HttpError(400, "缺少 turnId", "invalid_request");
    const round = Math.max(1, Math.floor(Number(body.round ?? 1) || 1));
    const requestId = String(body.requestId ?? "").trim() || `${turnId}:${round}`;
    const messages = Array.isArray(body.messages) ? body.messages : [];
    if (messages.length === 0) throw new HttpError(400, "缺少 messages", "invalid_request");
    return { conversationId, turnId, requestId, round, messages };
  }

  async handleTurnRequest(body: TurnRequestBody, owner: string, res: ServerResponse): Promise<void> {
    const purpose = body.purpose === "title" ? "title" : "chat";
    let resolved: ReturnType<typeof resolveModel>;
    try {
      resolved = resolveModel(this.config, body.model);
    } catch (e) {
      if (e instanceof ModelNotFoundError) throw new HttpError(404, e.message, "model_not_found");
      throw e;
    }
    if (purpose === "title") {
      await this.streamStateless(body, resolved, res);
      return;
    }

    const { conversationId, turnId, requestId, round, messages } = this.validateChatBody(body);
    const conv = this.store.ensureConversation(owner, conversationId, resolved.model.model);
    const normalizedInput = normalizeClientMessages(messages as never[]);
    this.store.upsertClientMessages(conv, messages as never[], turnId);

    // 确保本轮用户消息在规范存储中存在（极端情况下客户端只传了 turnId）
    const lastUser = [...normalizedInput].reverse().find((m) => m.role === "user");
    this.store.ensureUserMessage(conv.conversation_id, turnId, lastUser?.content ?? "");

    // 幂等：同 requestId 重试直接重放事件日志；流式中则附着直播
    const existing = this.store.getRequest(requestId);
    if (existing) {
      if (existing.conversation_id !== conv.conversation_id) {
        throw new HttpError(409, "requestId 冲突", "request_conflict");
      }
      const logs = this.store.listEvents(requestId);
      if (existing.status === "streaming") {
        this.attachSse(res, requestId, logs);
        return;
      }
      this.attachSse(res, requestId, logs, true);
      return;
    }

    const active = this.store.getStreamingRequestForTurn(conv.conversation_id, turnId);
    if (active) {
      throw new HttpError(409, "该轮次仍在生成中，请稍后重试或同步结果", "turn_busy");
    }
    if (this.store.countActiveRequestsForOwner(owner) >= this.config.server.maxConcurrentTurnsPerOwner) {
      throw new HttpError(429, "并发请求过多，请稍后重试", "too_many_requests");
    }

    const assistantIndex = round - 1;
    const providerName = resolved.alias && resolved.alias !== "auto" ? resolved.alias : resolved.model.model;
    const assistantRow = this.store.prepareAssistantRow(
      conv,
      turnId,
      assistantIndex,
      resolved.model.model,
      providerName,
    );
    this.store.ensureTurn(conv.conversation_id, turnId, turnId, resolved.model.model, providerName);
    this.store.updateTurn(conv.conversation_id, turnId, { status: "streaming", error: null });
    this.store.createRequest({
      requestId,
      conversationId: conv.conversation_id,
      turnId,
      round,
      assistantMessageId: assistantRow.message_id,
      model: resolved.model.model,
    });

    // 先挂 SSE 订阅，再启动后台任务，避免丢失最早的事件
    this.attachSse(res, requestId, []);
    const upstreamMessages = buildUpstreamMessages(this.store, conv, messages, turnId);
    setImmediate(() => {
      this.runChatJob({
        owner,
        conv,
        requestId,
        turnId,
        round,
        assistantMessageId: assistantRow.message_id,
        resolved,
        providerName,
        systemPrompt: String(body.systemPrompt ?? ""),
        tools: Array.isArray(body.tools) ? body.tools : [],
        params: body.params && typeof body.params === "object" ? body.params : undefined,
        messages: upstreamMessages,
      }).catch((e) => {
        // 理论不会到这里（runChatJob 内部已兜底），做最后保护
        this.finishWithError(conv, requestId, turnId, assistantRow.message_id, `中转内部错误：${(e as Error).message}`);
      });
    });
  }

  private attachSse(
    res: ServerResponse,
    requestId: string,
    replayEvents: Array<Record<string, unknown>>,
    endAfterReplay = false,
  ): void {
    const sse = prepareSse(res, this.config.server.sseHeartbeatMs);
    const sub = {
      lastSeq: 0,
      send: (event: Record<string, unknown>) => {
        const seq = typeof event.seq === "number" ? event.seq : 0;
        if (seq > 0) {
          if (seq <= sub.lastSeq) return;
          sub.lastSeq = seq;
        }
        if (sse.isClosed()) return;
        try {
          res.write(`data: ${JSON.stringify(event)}\n\n`);
        } catch {
          sse.close();
        }
      },
      end: () => sse.close(),
    };
    const unsubscribe = this.bus.subscribe(requestId, sub);
    sse.onClose(() => {
      try {
        unsubscribe();
      } catch {
        /* ignore */
      }
    });
    for (const ev of replayEvents) sub.send(ev);
    if (endAfterReplay) {
      const last = replayEvents[replayEvents.length - 1];
      if (!last || (last.type !== "done" && last.type !== "error")) {
        const fallback =
          replayEvents.length === 0
            ? { type: "error", message: "请求已结束，但没有记录到事件" }
            : { type: "done", finishReason: "stop" };
        sub.send(fallback);
      }
      sse.close();
    }
  }

  private async streamStateless(
    body: TurnRequestBody,
    resolved: ReturnType<typeof resolveModel>,
    res: ServerResponse,
  ): Promise<void> {
    const sse = prepareSse(res, this.config.server.sseHeartbeatMs);
    let seq = 0;
    const write = (event: RelayEvent) => {
      seq++;
      const payload: Record<string, unknown> = { ...event, seq };
      if (event.type === "usage") payload.usage = toWireUsage(event.usage);
      sse.write(`data: ${JSON.stringify(payload)}\n\n`);
    };
    const controller = new AbortController();
    sse.onClose(() => {
      if (!controller.signal.aborted) controller.abort(new Error("客户端断开"));
    });
    try {
      const messages = normalizeClientMessages(Array.isArray(body.messages) ? (body.messages as never[]) : []);
      let doneSent = false;
      for await (const ev of this.adapterStream(resolved, {
        systemPrompt: String(body.systemPrompt ?? ""),
        messages,
        tools: Array.isArray(body.tools) ? body.tools : [],
        params: body.params && typeof body.params === "object" ? body.params : undefined,
        signal: controller.signal,
      })) {
        if (ev.type === "done" || ev.type === "error") doneSent = true;
        write(ev);
        if (ev.type === "error") break;
      }
      if (!doneSent && !sse.isClosed()) write({ type: "done", finishReason: "stop" });
    } catch (e) {
      if (!sse.isClosed()) write({ type: "error", message: (e as Error).message || "中转错误" });
    } finally {
      sse.close();
    }
  }

  adapterStream(
    resolved: ReturnType<typeof resolveModel>,
    args: {
      systemPrompt: string;
      messages: ReturnType<typeof normalizeClientMessages>;
      tools: NonNullable<TurnRequestBody["tools"]>;
      params?: Record<string, unknown>;
      signal?: AbortSignal;
    },
  ) {
    const adapter = adapterForProtocol(resolved.model.protocol);
    return adapter.stream(
      {
        model: resolved.model,
        modelAlias: resolved.alias,
        systemPrompt: args.systemPrompt,
        messages: args.messages,
        tools: args.tools,
        params: args.params,
        signal: args.signal,
        timeouts: {
          connectMs: this.config.server.upstreamConnectTimeoutMs,
          idleMs: this.config.server.upstreamIdleTimeoutMs,
        },
      },
      this.fetchImpl,
    );
  }

  private appendAndPublish(requestId: string, event: Record<string, unknown>): Record<string, unknown> {
    const stored = this.store.appendEvent(requestId, event as { type: string } & Record<string, unknown>);
    this.bus.publish(requestId, stored);
    return stored;
  }

  private finishWithError(
    conv: ConversationRow,
    requestId: string,
    turnId: string,
    assistantMessageId: string,
    message: string,
  ): void {
    const req = this.store.getRequest(requestId);
    if (req && req.status !== "streaming") return;
    const msgRow = this.store.getMessage(assistantMessageId);
    this.store.updateAssistant(assistantMessageId, {
      status: "failed",
      error: message,
      content: msgRow?.content ?? "",
      processText: msgRow?.process_text ?? "",
      reasoning: msgRow?.reasoning ?? "",
    });
    this.store.updateRequest(requestId, { status: "failed", error: message });
    const rev = this.store.bumpRevision(conv.conversation_id);
    this.store.updateTurn(conv.conversation_id, turnId, {
      status: "failed",
      error: message,
      revision: rev,
    });
    const lastEvent = this.store.listEvents(requestId).slice(-1)[0];
    if (!lastEvent || (lastEvent.type !== "error" && lastEvent.type !== "done")) {
      this.appendAndPublish(requestId, { type: "error", message });
    }
    this.bus.complete(requestId);
  }

  private async runChatJob(job: {
    owner: string;
    conv: ConversationRow;
    requestId: string;
    turnId: string;
    round: number;
    assistantMessageId: string;
    resolved: ReturnType<typeof resolveModel>;
    providerName: string;
    systemPrompt: string;
    tools: NonNullable<TurnRequestBody["tools"]>;
    params?: Record<string, unknown>;
    messages: ReturnType<typeof buildUpstreamMessages>;
  }): Promise<void> {
    const { conv, requestId, turnId, assistantMessageId, resolved, providerName, messages } = job;
    const workflowMode = job.tools.some((t) => t.name === "reply" || t.name === "draft");
    let streamedText = "";
    let reasoningText = "";
    let usage: NormalizedUsage | null = null;
    let toolCalls: NormalizedToolCall[] = [];
    let finishReason: string | null = null;
    let errorMessage: string | null = null;
    let lastPersistAt = 0;

    const persistProgress = (force: boolean) => {
      const now = Date.now();
      if (!force && now - lastPersistAt < 150) return;
      lastPersistAt = now;
      this.store.updateAssistant(assistantMessageId, {
        content: workflowMode ? "" : streamedText,
        processText: workflowMode ? streamedText : "",
        reasoning: reasoningText,
        toolCalls,
        usage: toAictUsage(usage) ?? {},
      });
    };

    try {
      for await (const ev of this.adapterStream(resolved, {
        systemPrompt: job.systemPrompt,
        messages,
        tools: job.tools,
        params: job.params,
      })) {
        if (ev.type === "text") {
          if (!ev.delta) continue;
          streamedText += ev.delta;
          persistProgress(false);
          this.appendAndPublish(requestId, { type: "text", delta: ev.delta });
          continue;
        }
        if (ev.type === "reasoning") {
          if (!ev.delta) continue;
          reasoningText += ev.delta;
          persistProgress(false);
          this.appendAndPublish(requestId, { type: "reasoning", delta: ev.delta });
          continue;
        }
        if (ev.type === "toolCalls") {
          toolCalls = ev.calls;
          persistProgress(true);
          this.appendAndPublish(requestId, { type: "toolCalls", calls: ev.calls });
          continue;
        }
        if (ev.type === "usage") {
          usage = ev.usage;
          persistProgress(true);
          this.appendAndPublish(requestId, { type: "usage", usage: toWireUsage(ev.usage) });
          continue;
        }
        if (ev.type === "error") {
          errorMessage = ev.message || "上游返回错误";
          break;
        }
        if (ev.type === "done") {
          finishReason = ev.finishReason || "stop";
          break;
        }
      }
    } catch (e) {
      errorMessage = `中转上游异常：${(e as Error)?.message || String(e)}`;
    }

    if (errorMessage) {
      this.finishWithError(conv, requestId, turnId, assistantMessageId, errorMessage);
      return;
    }

    // 最终落库
    const replyCall = toolCalls.find((c) => c.name === "reply");
    let finalContent = workflowMode ? "" : streamedText;
    let finalProcessText = workflowMode ? streamedText : "";
    let turnStatus: "completed" | "awaiting_client" = "completed";
    let rowStatus = "done";
    let finalFinish = finishReason || "stop";

    if (toolCalls.length > 0) {
      if (replyCall) {
        const args = safeJsonParseArgs(replyCall.arguments);
        const replyContent =
          typeof args.content === "string"
            ? args.content
            : typeof args.text === "string"
              ? args.text
              : streamedText;
        finalContent = replyContent;
        finalProcessText = streamedText;
        turnStatus = "completed";
        rowStatus = "done";
        finalFinish = finishReason && finishReason !== "tool_calls" ? finishReason : "stop";
      } else {
        turnStatus = "awaiting_client";
        rowStatus = "awaiting_client";
        finalFinish = finishReason || "tool_calls";
        if (workflowMode) {
          finalContent = "";
          finalProcessText = streamedText;
        } else {
          finalContent = streamedText;
          finalProcessText = "";
        }
      }
    } else {
      if (workflowMode) {
        // 工作流未调用 reply：可能是 draft 重试前的临时文本，或最终降级为普通答复；保留为正文兜底
        finalContent = streamedText;
        finalProcessText = streamedText;
      } else {
        finalContent = streamedText;
        finalProcessText = "";
      }
      turnStatus = "completed";
      rowStatus = "done";
      finalFinish = finishReason || "stop";
    }

    this.store.updateAssistant(assistantMessageId, {
      content: finalContent,
      reasoning: reasoningText,
      processText: finalProcessText,
      toolCalls,
      usage: toAictUsage(usage) ?? {},
      error: null,
      status: rowStatus,
      model: resolved.model.model,
      providerName,
    });
    this.store.updateRequest(requestId, { status: "completed", finishReason: finalFinish, error: null });
    const rev = this.store.bumpRevision(conv.conversation_id);
    this.store.updateTurn(conv.conversation_id, turnId, {
      status: turnStatus,
      error: null,
      revision: rev,
      model: resolved.model.model,
      providerName,
    });
    this.appendAndPublish(requestId, { type: "done", finishReason: finalFinish });
    this.bus.complete(requestId);
  }
}
