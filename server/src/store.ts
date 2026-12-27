import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  ClientMessage,
  ClientToolCall,
  ClientToolRun,
  NormalizedToolCall,
  NormalizedToolRun,
  SyncConversationRequest,
} from "./types.ts";

export interface ConversationRow {
  conversation_id: string;
  owner: string;
  client_conversation_id: string;
  title: string;
  model: string;
  revision: number;
  created_at: number;
  updated_at: number;
}

export interface MessageRow {
  message_id: string;
  conversation_id: string;
  turn_id: string;
  turn_order: number;
  assistant_index: number;
  role: string;
  content: string;
  reasoning: string;
  process_text: string;
  tool_calls_json: string;
  tool_runs_json: string;
  usage_json: string;
  model: string;
  provider_name: string;
  error: string | null;
  status: string;
  server_generated: number;
  created_at: number;
  updated_at: number;
}

export interface TurnRow {
  conversation_id: string;
  turn_id: string;
  user_message_id: string;
  model: string;
  provider_name: string;
  status: string;
  error: string | null;
  revision: number;
  created_at: number;
  updated_at: number;
}

export interface RequestRow {
  request_id: string;
  conversation_id: string;
  turn_id: string;
  round: number;
  assistant_message_id: string;
  model: string;
  status: string;
  finish_reason: string | null;
  error: string | null;
  started_at: number;
  finished_at: number | null;
}

export interface AssistantPatch {
  content?: string;
  reasoning?: string;
  processText?: string;
  toolCalls?: NormalizedToolCall[];
  toolRuns?: NormalizedToolRun[];
  usage?: Record<string, number>;
  error?: string | null;
  status?: string;
  model?: string;
  providerName?: string;
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function makeId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
}

function deterministicAssistantId(conversationId: string, turnId: string, assistantIndex: number): string {
  const h = crypto
    .createHash("sha1")
    .update(`${conversationId}\u0000${turnId}\u0000${assistantIndex}`)
    .digest("hex")
    .slice(0, 24);
  return `srv_msg_${h}`;
}

export function normalizeToolCalls(raw: ClientToolCall[] | undefined): NormalizedToolCall[] {
  if (!Array.isArray(raw)) return [];
  const out: NormalizedToolCall[] = [];
  raw.forEach((c, idx) => {
    if (!c || !c.name) return;
    const id = String(c.id && c.id.trim() ? c.id : `call_${idx}_${crypto.randomBytes(3).toString("hex")}`);
    const args = typeof c.arguments === "string" ? c.arguments : JSON.stringify(c.arguments ?? {});
    out.push({ id, name: String(c.name), arguments: args || "{}" });
  });
  return out;
}

export function normalizeToolRuns(raw: ClientToolRun[] | undefined): NormalizedToolRun[] {
  if (!Array.isArray(raw)) return [];
  const out: NormalizedToolRun[] = [];
  raw.forEach((r, idx) => {
    if (!r) return;
    const id = String(r.id && r.id.trim() ? r.id : `call_${idx}`);
    const resultText =
      typeof r.resultText === "string"
        ? r.resultText
        : typeof r.result === "string"
          ? r.result
          : "";
    out.push({
      id,
      name: String(r.name ?? ""),
      arguments: typeof r.arguments === "string" ? r.arguments : JSON.stringify(r.arguments ?? {}),
      status: String(r.status ?? "done"),
      resultText,
      error: r.error === undefined ? null : r.error,
    });
  });
  return out;
}

function normalizeStoredToolRuns(raw: unknown[]): NormalizedToolRun[] {
  return normalizeToolRuns(raw as ClientToolRun[]);
}

function rowToSyncAssistant(row: MessageRow): Record<string, unknown> {
  const toolRuns = normalizeStoredToolRuns(parseJson<unknown[]>(row.tool_runs_json, []));
  const usage = parseJson<Record<string, number> | null>(row.usage_json, null);
  return {
    id: row.message_id,
    role: "assistant",
    assistantIndex: row.assistant_index,
    content: row.content,
    reasoning: row.reasoning,
    processText: row.process_text,
    toolCalls: parseJson<unknown[]>(row.tool_calls_json, []),
    toolRuns,
    usage: usage && Object.keys(usage).length > 0 ? usage : null,
    model: row.model,
    providerName: row.provider_name,
    error: row.error,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class Store {
  db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  close(): void {
    this.db.close();
  }

  private now(): number {
    return Date.now();
  }

  // ---------------- conversations ----------------

  getConversation(owner: string, clientConversationId: string): ConversationRow | undefined {
    return this.db
      .prepare("SELECT * FROM conversations WHERE owner = ? AND client_conversation_id = ?")
      .get(owner, clientConversationId) as unknown as ConversationRow | undefined;
  }

  ensureConversation(owner: string, clientConversationId: string, model: string): ConversationRow {
    const existing = this.getConversation(owner, clientConversationId);
    if (existing) {
      if (model && existing.model !== model) {
        this.db
          .prepare("UPDATE conversations SET model = ?, updated_at = ? WHERE conversation_id = ?")
          .run(model, this.now(), existing.conversation_id);
        existing.model = model;
      }
      return existing;
    }
    const now = this.now();
    const conversationId = `${owner}:${clientConversationId}`;
    this.db
      .prepare(
        `INSERT INTO conversations(conversation_id, owner, client_conversation_id, title, model, revision, created_at, updated_at)
         VALUES(?, ?, ?, '', ?, 0, ?, ?)`,
      )
      .run(conversationId, owner, clientConversationId, model || "", now, now);
    return this.getConversation(owner, clientConversationId)!;
  }

  bumpRevision(conversationId: string): number {
    const now = this.now();
    this.db
      .prepare("UPDATE conversations SET revision = revision + 1, updated_at = ? WHERE conversation_id = ?")
      .run(now, conversationId);
    const row = this.db
      .prepare("SELECT revision FROM conversations WHERE conversation_id = ?")
      .get(conversationId) as unknown as { revision: number } | undefined;
    return row?.revision ?? 0;
  }

  // ---------------- messages ----------------

  private getMessageById(messageId: string): MessageRow | undefined {
    return this.db
      .prepare("SELECT * FROM messages WHERE message_id = ?")
      .get(messageId) as unknown as MessageRow | undefined;
  }

  private getAssistantSlot(conversationId: string, turnId: string, assistantIndex: number): MessageRow | undefined {
    return this.db
      .prepare(
        "SELECT * FROM messages WHERE conversation_id = ? AND turn_id = ? AND role = 'assistant' AND assistant_index = ?",
      )
      .get(conversationId, turnId, assistantIndex) as unknown as MessageRow | undefined;
  }

  private maxTurnOrder(conversationId: string): number {
    const row = this.db
      .prepare("SELECT COALESCE(MAX(turn_order), -1) AS m FROM messages WHERE conversation_id = ?")
      .get(conversationId) as unknown as { m: number };
    return row?.m ?? -1;
  }

  private getUserMessageByTurn(conversationId: string, turnId: string): MessageRow | undefined {
    return this.db
      .prepare("SELECT * FROM messages WHERE conversation_id = ? AND message_id = ? AND role = 'user'")
      .get(conversationId, turnId) as unknown as MessageRow | undefined;
  }

  ensureUserMessage(conversationId: string, turnId: string, fallbackContent: string): MessageRow {
    const existing = this.getUserMessageByTurn(conversationId, turnId);
    if (existing) return existing;
    const existingById = this.getMessageById(turnId);
    if (existingById && existingById.conversation_id === conversationId) return existingById;
    const now = this.now();
    const order = this.maxTurnOrder(conversationId) + 1;
    this.db
      .prepare(
        `INSERT INTO messages(message_id, conversation_id, turn_id, turn_order, assistant_index, role,
          content, reasoning, process_text, tool_calls_json, tool_runs_json, usage_json,
          model, provider_name, error, status, server_generated, created_at, updated_at)
         VALUES(?, ?, ?, ?, 0, 'user', ?, '', '', '[]', '[]', '{}', '', '', NULL, 'ok', 0, ?, ?)`,
      )
      .run(turnId, conversationId, turnId, order, fallbackContent || "", now, now);
    return this.getUserMessageByTurn(conversationId, turnId)!;
  }

  /**
   * 把客户端历史合并进规范存储。
   * - 用户消息按消息 id upsert；
   * - 助手消息按 (turnId, assistantIndex) 对应到规范槽位：服务器生成的槽位与客户端本地占位消息不会重复；
   * - 只持久化到当前真实 turnId 为止；之后的合成草稿重试消息（draft nudge）不入库；
   *   但当前 turn 之后带 toolCalls 的助手消息（工具轮）会入库。
   */
  upsertClientMessages(conversation: ConversationRow, messages: ClientMessage[], realTurnId?: string): void {
    if (!Array.isArray(messages) || messages.length === 0) return;
    const now = this.now();
    let cutoff = realTurnId ? messages.findIndex((m) => m && m.id === realTurnId && String(m.role).toLowerCase() === "user") : -1;
    if (cutoff < 0) {
      for (let i = messages.length - 1; i >= 0; i--) {
        if (String(messages[i]?.role ?? "").toLowerCase() === "user") {
          cutoff = i;
          break;
        }
      }
    }
    if (cutoff < 0) cutoff = messages.length - 1;

    let currentTurnId: string | null = null;
    let currentTurnOrder = 0;
    let currentAssistantIndex = 0;
    let nextTurnOrder = this.maxTurnOrder(conversation.conversation_id) + 1;

    const begin = () => this.db.exec("BEGIN IMMEDIATE");
    const commit = () => this.db.exec("COMMIT");
    const rollback = () => {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        /* ignore */
      }
    };

    begin();
    try {
      for (let i = 0; i < messages.length; i++) {
        const msg = messages[i];
        if (!msg || typeof msg !== "object") continue;
        const role = String(msg.role ?? "").toLowerCase();
        const persist = i <= cutoff || (role === "assistant" && Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0);
        if (!persist) continue;
        if (i > cutoff && role === "user") continue;

        if (role === "user") {
          const rawId = msg.id && String(msg.id).trim() ? String(msg.id) : makeId("usr");
          const existing = this.getMessageById(rawId);
          const content = typeof msg.content === "string" ? msg.content : "";
          if (existing && existing.conversation_id === conversation.conversation_id) {
            const createdAt = existing.created_at;
            this.db
              .prepare("UPDATE messages SET content = ?, updated_at = ? WHERE message_id = ?")
              .run(content, now, rawId);
            currentTurnId = rawId;
            currentTurnOrder = existing.turn_order;
            void createdAt;
          } else {
            currentTurnOrder = nextTurnOrder++;
            this.db
              .prepare(
                `INSERT INTO messages(message_id, conversation_id, turn_id, turn_order, assistant_index, role,
                  content, reasoning, process_text, tool_calls_json, tool_runs_json, usage_json,
                  model, provider_name, error, status, server_generated, created_at, updated_at)
                 VALUES(?, ?, ?, ?, 0, 'user', ?, '', '', '[]', '[]', '{}', '', '', NULL, 'ok', 0, ?, ?)`,
              )
              .run(rawId, conversation.conversation_id, rawId, currentTurnOrder, content, msg.createdAt ?? now, now);
            currentTurnId = rawId;
          }
          currentAssistantIndex = 0;
          continue;
        }

        if (role !== "assistant") continue;
        const turnId = currentTurnId ?? realTurnId ?? `orphan_${i}`;
        if (!currentTurnId) {
          currentTurnOrder = nextTurnOrder++;
          currentTurnId = turnId;
          currentAssistantIndex = 0;
        }
        const assistantIndex = currentAssistantIndex++;
        const clientCalls = normalizeToolCalls(msg.toolCalls);
        const clientRuns = normalizeToolRuns(msg.toolRuns);
        const clientContent = typeof msg.content === "string" ? msg.content : "";
        const clientReasoning = typeof msg.reasoning === "string" ? msg.reasoning : "";
        const clientProcessText = typeof msg.processText === "string" ? msg.processText : "";

        const existing = this.getAssistantSlot(conversation.conversation_id, turnId, assistantIndex);
        if (existing) {
          const existingCalls = parseJson<NormalizedToolCall[]>(existing.tool_calls_json, []);
          const existingRuns = normalizeStoredToolRuns(parseJson<unknown[]>(existing.tool_runs_json, []));
          const keepServer =
            existing.server_generated === 1 &&
            existing.status !== "failed" &&
            (existing.content.length >= clientContent.length || existing.status === "completed") &&
            clientRuns.length <= existingRuns.length &&
            clientCalls.length <= existingCalls.length &&
            existing.content.length > 0;
          const nextContent = keepServer ? existing.content : clientContent;
          const nextReasoning = keepServer ? existing.reasoning : clientReasoning;
          const nextProcessText = keepServer ? existing.process_text : clientProcessText;
          const nextCalls = clientCalls.length > 0 ? clientCalls : existingCalls;
          const nextRuns = clientRuns.length > 0 ? clientRuns : existingRuns;
          this.db
            .prepare(
              `UPDATE messages SET content = ?, reasoning = ?, process_text = ?,
                tool_calls_json = ?, tool_runs_json = ?, updated_at = ?
               WHERE message_id = ?`,
            )
            .run(
              nextContent,
              nextReasoning,
              nextProcessText,
              JSON.stringify(nextCalls),
              JSON.stringify(nextRuns),
              now,
              existing.message_id,
            );
          continue;
        }

        let id = msg.id && String(msg.id).trim() ? String(msg.id) : makeId("msg");
        if (this.getMessageById(id)) id = makeId("msg");
        this.db
          .prepare(
            `INSERT INTO messages(message_id, conversation_id, turn_id, turn_order, assistant_index, role,
              content, reasoning, process_text, tool_calls_json, tool_runs_json, usage_json,
              model, provider_name, error, status, server_generated, created_at, updated_at)
             VALUES(?, ?, ?, ?, ?, 'assistant', ?, ?, ?, ?, ?, '{}', ?, '', NULL, 'ok', 0, ?, ?)`,
          )
          .run(
            id,
            conversation.conversation_id,
            turnId,
            currentTurnOrder,
            assistantIndex,
            clientContent,
            clientReasoning,
            clientProcessText,
            JSON.stringify(clientCalls),
            JSON.stringify(clientRuns),
            "",
            msg.createdAt ?? now,
            now,
          );
      }
      commit();
    } catch (e) {
      rollback();
      throw e;
    }
  }

  /** 为一次新的模型调用准备助手消息槽位（重置草稿重试/重发时的旧内容）。 */
  prepareAssistantRow(
    conversation: ConversationRow,
    turnId: string,
    assistantIndex: number,
    model: string,
    providerName: string,
  ): MessageRow {
    const now = this.now();
    const userRow = this.getUserMessageByTurn(conversation.conversation_id, turnId);
    const turnOrder = userRow ? userRow.turn_order : this.maxTurnOrder(conversation.conversation_id) + 1;
    const existing = this.getAssistantSlot(conversation.conversation_id, turnId, assistantIndex);
    if (existing) {
      this.db
        .prepare(
          `UPDATE messages SET content = '', reasoning = '', process_text = '',
            tool_calls_json = '[]', tool_runs_json = '[]', usage_json = '{}',
            model = ?, provider_name = ?, error = NULL, status = 'streaming',
            server_generated = 1, updated_at = ?
           WHERE message_id = ?`,
        )
        .run(model, providerName, now, existing.message_id);
      return this.getAssistantSlot(conversation.conversation_id, turnId, assistantIndex)!;
    }
    const id = deterministicAssistantId(conversation.conversation_id, turnId, assistantIndex);
    this.db
      .prepare(
        `INSERT INTO messages(message_id, conversation_id, turn_id, turn_order, assistant_index, role,
          content, reasoning, process_text, tool_calls_json, tool_runs_json, usage_json,
          model, provider_name, error, status, server_generated, created_at, updated_at)
         VALUES(?, ?, ?, ?, ?, 'assistant', '', '', '', '[]', '[]', '{}', ?, ?, NULL, 'streaming', 1, ?, ?)`,
      )
      .run(id, conversation.conversation_id, turnId, turnOrder, assistantIndex, model, providerName, now, now);
    return this.getAssistantSlot(conversation.conversation_id, turnId, assistantIndex)!;
  }

  updateAssistant(messageId: string, patch: AssistantPatch): void {
    const sets: string[] = [];
    const params: Array<string | number | null> = [];
    if (patch.content !== undefined) {
      sets.push("content = ?");
      params.push(patch.content);
    }
    if (patch.reasoning !== undefined) {
      sets.push("reasoning = ?");
      params.push(patch.reasoning);
    }
    if (patch.processText !== undefined) {
      sets.push("process_text = ?");
      params.push(patch.processText);
    }
    if (patch.toolCalls !== undefined) {
      sets.push("tool_calls_json = ?");
      params.push(JSON.stringify(patch.toolCalls));
    }
    if (patch.toolRuns !== undefined) {
      sets.push("tool_runs_json = ?");
      params.push(JSON.stringify(patch.toolRuns));
    }
    if (patch.usage !== undefined) {
      sets.push("usage_json = ?");
      params.push(JSON.stringify(patch.usage));
    }
    if (patch.error !== undefined) {
      sets.push("error = ?");
      params.push(patch.error);
    }
    if (patch.status !== undefined) {
      sets.push("status = ?");
      params.push(patch.status);
    }
    if (patch.model !== undefined) {
      sets.push("model = ?");
      params.push(patch.model);
    }
    if (patch.providerName !== undefined) {
      sets.push("provider_name = ?");
      params.push(patch.providerName);
    }
    if (sets.length === 0) return;
    sets.push("updated_at = ?");
    params.push(this.now());
    params.push(messageId);
    this.db.prepare(`UPDATE messages SET ${sets.join(", ")} WHERE message_id = ?`).run(...params);
  }

  getAssistantRow(conversationId: string, turnId: string, assistantIndex: number): MessageRow | undefined {
    return this.getAssistantSlot(conversationId, turnId, assistantIndex);
  }

  listConversationMessages(conversationId: string): MessageRow[] {
    return this.db
      .prepare(
        `SELECT * FROM messages WHERE conversation_id = ?
         ORDER BY turn_order ASC, CASE WHEN role = 'user' THEN 0 ELSE 1 END ASC, assistant_index ASC, created_at ASC`,
      )
      .all(conversationId) as unknown as MessageRow[];
  }

  getMessage(messageId: string): MessageRow | undefined {
    return this.getMessageById(messageId);
  }

  // ---------------- turns / requests ----------------

  ensureTurn(
    conversationId: string,
    turnId: string,
    userMessageId: string,
    model: string,
    providerName: string,
  ): TurnRow {
    const existing = this.getTurn(conversationId, turnId);
    if (existing) {
      this.db
        .prepare("UPDATE turns SET model = ?, provider_name = ?, updated_at = ? WHERE conversation_id = ? AND turn_id = ?")
        .run(model, providerName, this.now(), conversationId, turnId);
      return this.getTurn(conversationId, turnId)!;
    }
    const now = this.now();
    this.db
      .prepare(
        `INSERT INTO turns(conversation_id, turn_id, user_message_id, model, provider_name, status, error, revision, created_at, updated_at)
         VALUES(?, ?, ?, ?, ?, 'streaming', NULL, 0, ?, ?)`,
      )
      .run(conversationId, turnId, userMessageId, model, providerName, now, now);
    return this.getTurn(conversationId, turnId)!;
  }

  getTurn(conversationId: string, turnId: string): TurnRow | undefined {
    return this.db
      .prepare("SELECT * FROM turns WHERE conversation_id = ? AND turn_id = ?")
      .get(conversationId, turnId) as unknown as TurnRow | undefined;
  }

  updateTurn(
    conversationId: string,
    turnId: string,
    patch: { status?: string; error?: string | null; revision?: number; model?: string; providerName?: string },
  ): void {
    const sets: string[] = [];
    const params: Array<string | number | null> = [];
    if (patch.status !== undefined) {
      sets.push("status = ?");
      params.push(patch.status);
    }
    if (patch.error !== undefined) {
      sets.push("error = ?");
      params.push(patch.error);
    }
    if (patch.revision !== undefined) {
      sets.push("revision = ?");
      params.push(patch.revision);
    }
    if (patch.model !== undefined) {
      sets.push("model = ?");
      params.push(patch.model);
    }
    if (patch.providerName !== undefined) {
      sets.push("provider_name = ?");
      params.push(patch.providerName);
    }
    if (sets.length === 0) return;
    sets.push("updated_at = ?");
    params.push(this.now());
    params.push(conversationId);
    params.push(turnId);
    this.db
      .prepare(`UPDATE turns SET ${sets.join(", ")} WHERE conversation_id = ? AND turn_id = ?`)
      .run(...params);
  }

  createRequest(row: {
    requestId: string;
    conversationId: string;
    turnId: string;
    round: number;
    assistantMessageId: string;
    model: string;
  }): RequestRow {
    const now = this.now();
    this.db
      .prepare(
        `INSERT INTO turn_requests(request_id, conversation_id, turn_id, round, assistant_message_id, model, status, finish_reason, error, started_at, finished_at)
         VALUES(?, ?, ?, ?, ?, ?, 'streaming', NULL, NULL, ?, NULL)`,
      )
      .run(row.requestId, row.conversationId, row.turnId, row.round, row.assistantMessageId, row.model, now);
    return this.getRequest(row.requestId)!;
  }

  getRequest(requestId: string): RequestRow | undefined {
    return this.db
      .prepare("SELECT * FROM turn_requests WHERE request_id = ?")
      .get(requestId) as unknown as RequestRow | undefined;
  }

  getStreamingRequestForTurn(conversationId: string, turnId: string): RequestRow | undefined {
    return this.db
      .prepare(
        "SELECT * FROM turn_requests WHERE conversation_id = ? AND turn_id = ? AND status = 'streaming' LIMIT 1",
      )
      .get(conversationId, turnId) as unknown as RequestRow | undefined;
  }

  updateRequest(
    requestId: string,
    patch: { status?: string; finishReason?: string | null; error?: string | null },
  ): void {
    const sets: string[] = [];
    const params: Array<string | number | null> = [];
    if (patch.status !== undefined) {
      sets.push("status = ?");
      params.push(patch.status);
    }
    if (patch.finishReason !== undefined) {
      sets.push("finish_reason = ?");
      params.push(patch.finishReason);
    }
    if (patch.error !== undefined) {
      sets.push("error = ?");
      params.push(patch.error);
    }
    if (sets.length === 0) return;
    if (patch.status !== undefined && patch.status !== "streaming") {
      sets.push("finished_at = ?");
      params.push(this.now());
    }
    params.push(requestId);
    this.db.prepare(`UPDATE turn_requests SET ${sets.join(", ")} WHERE request_id = ?`).run(...params);
  }

  countActiveRequestsForOwner(owner: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS c FROM turn_requests r
         JOIN conversations conv ON conv.conversation_id = r.conversation_id
         WHERE conv.owner = ? AND r.status = 'streaming'`,
      )
      .get(owner) as unknown as { c: number };
    return row?.c ?? 0;
  }

  // ---------------- events ----------------

  appendEvent(requestId: string, event: { type: string } & Record<string, unknown>): Record<string, unknown> {
    const row = this.db
      .prepare("SELECT COALESCE(MAX(seq), 0) AS m FROM turn_events WHERE request_id = ?")
      .get(requestId) as unknown as { m: number };
    const seq = (row?.m ?? 0) + 1;
    const full = { ...event, seq };
    this.db
      .prepare("INSERT INTO turn_events(request_id, seq, type, data_json, created_at) VALUES(?, ?, ?, ?, ?)")
      .run(requestId, seq, String(event.type), JSON.stringify(full), this.now());
    return full;
  }

  listEvents(requestId: string): Array<Record<string, unknown>> {
    const rows = this.db
      .prepare("SELECT data_json FROM turn_events WHERE request_id = ? ORDER BY seq ASC")
      .all(requestId) as unknown as Array<{ data_json: string }>;
    return rows.map((r) => parseJson<Record<string, unknown>>(r.data_json, {}));
  }

  // ---------------- sync / panel ----------------

  syncPull(owner: string, requests: SyncConversationRequest[], limit = 100): Record<string, unknown> {
    const safeLimit = Math.max(1, Math.min(500, Math.floor(limit || 100)));
    const out: Array<Record<string, unknown>> = [];
    for (const req of requests) {
      const id = String(req?.id ?? "");
      if (!id) continue;
      const since = Math.max(0, Math.floor(Number(req?.sinceRevision ?? 0) || 0));
      const conv = this.getConversation(owner, id);
      if (!conv) {
        out.push({ id, revision: 0, hasMore: false, turns: [] });
        continue;
      }
      const rows = this.db
        .prepare(
          `SELECT * FROM turns WHERE conversation_id = ? AND revision > ?
           ORDER BY revision ASC, updated_at ASC LIMIT ?`,
        )
        .all(conv.conversation_id, since, safeLimit + 1) as unknown as TurnRow[];
      const hasMore = rows.length > safeLimit;
      const included = hasMore ? rows.slice(0, safeLimit) : rows;
      const turns = included.map((t) => this.buildSyncTurn(t));
      const revision = hasMore && included.length > 0 ? included[included.length - 1].revision : conv.revision;
      out.push({ id, revision, hasMore, turns });
    }
    return { serverTime: this.now(), conversations: out };
  }

  private buildSyncTurn(turn: TurnRow): Record<string, unknown> {
    const user = this.db
      .prepare("SELECT * FROM messages WHERE conversation_id = ? AND message_id = ?")
      .get(turn.conversation_id, turn.user_message_id) as unknown as MessageRow | undefined;
    const assistants = this.db
      .prepare(
        "SELECT * FROM messages WHERE conversation_id = ? AND turn_id = ? AND role = 'assistant' ORDER BY assistant_index ASC",
      )
      .all(turn.conversation_id, turn.turn_id) as unknown as MessageRow[];
    return {
      turnId: turn.turn_id,
      userMessageId: turn.user_message_id,
      status: turn.status,
      model: turn.model,
      providerName: turn.provider_name,
      revision: turn.revision,
      updatedAt: turn.updated_at,
      error: turn.error,
      userMessage: user
        ? { id: user.message_id, role: "user", content: user.content, createdAt: user.created_at }
        : { id: turn.user_message_id, role: "user", content: "", createdAt: turn.created_at },
      assistantMessages: assistants.map(rowToSyncAssistant),
    };
  }

  getConversationDetail(owner: string, clientConversationId: string): Record<string, unknown> | null {
    const conv = this.getConversation(owner, clientConversationId);
    if (!conv) return null;
    const turnRows = this.db
      .prepare("SELECT * FROM turns WHERE conversation_id = ? ORDER BY created_at ASC")
      .all(conv.conversation_id) as unknown as TurnRow[];
    return {
      id: conv.client_conversation_id,
      model: conv.model,
      revision: conv.revision,
      createdAt: conv.created_at,
      updatedAt: conv.updated_at,
      turns: turnRows.map((t) => this.buildSyncTurn(t)),
      messages: this.listConversationMessages(conv.conversation_id).map((m) => ({
        id: m.message_id,
        role: m.role,
        turnId: m.turn_id,
        turnOrder: m.turn_order,
        assistantIndex: m.assistant_index,
        content: m.content,
        reasoning: m.reasoning,
        processText: m.process_text,
        toolCalls: parseJson(m.tool_calls_json, []),
        toolRuns: normalizeStoredToolRuns(parseJson<unknown[]>(m.tool_runs_json, [])),
        usage: parseJson(m.usage_json, {}),
        model: m.model,
        providerName: m.provider_name,
        error: m.error,
        status: m.status,
        serverGenerated: m.server_generated === 1,
        createdAt: m.created_at,
        updatedAt: m.updated_at,
      })),
    };
  }

  deleteConversation(owner: string, clientConversationId: string): boolean {
    const conv = this.getConversation(owner, clientConversationId);
    if (!conv) return false;
    const cid = conv.conversation_id;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          "DELETE FROM turn_events WHERE request_id IN (SELECT request_id FROM turn_requests WHERE conversation_id = ?)",
        )
        .run(cid);
      this.db.prepare("DELETE FROM turn_requests WHERE conversation_id = ?").run(cid);
      this.db.prepare("DELETE FROM turns WHERE conversation_id = ?").run(cid);
      this.db.prepare("DELETE FROM messages WHERE conversation_id = ?").run(cid);
      this.db.prepare("DELETE FROM conversations WHERE conversation_id = ?").run(cid);
      this.db.exec("COMMIT");
    } catch (e) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        /* ignore */
      }
      throw e;
    }
    return true;
  }

  /** 启动恢复：把上次进程退出时仍在 streaming 的请求/轮次标记为 interrupted，保留部分内容。 */
  recoverInterrupted(): number {
    const rows = this.db
      .prepare("SELECT * FROM turn_requests WHERE status = 'streaming'")
      .all() as unknown as RequestRow[];
    let count = 0;
    const errorText = "服务器重启，生成中断";
    for (const req of rows) {
      const rev = this.bumpRevision(req.conversation_id);
      this.updateRequest(req.request_id, { status: "interrupted", error: errorText });
      const msg = this.getMessage(req.assistant_message_id);
      if (msg && msg.status === "streaming") {
        this.updateAssistant(msg.message_id, { status: "interrupted", error: errorText });
      }
      const turn = this.getTurn(req.conversation_id, req.turn_id);
      if (turn && turn.status === "streaming") {
        this.updateTurn(req.conversation_id, req.turn_id, {
          status: "interrupted",
          error: errorText,
          revision: rev,
        });
      } else if (turn && turn.revision < rev) {
        this.updateTurn(req.conversation_id, req.turn_id, { revision: rev });
      }
      count++;
    }
    return count;
  }

  listAllConversationIds(owner: string): string[] {
    const rows = this.db
      .prepare("SELECT client_conversation_id FROM conversations WHERE owner = ? ORDER BY updated_at DESC")
      .all(owner) as unknown as Array<{ client_conversation_id: string }>;
    return rows.map((r) => r.client_conversation_id);
  }
}
