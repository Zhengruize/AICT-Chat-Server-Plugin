import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { RelayConfig, SyncConversationRequest, TurnRequestBody } from "./types.ts";
import { authenticate } from "./auth.ts";
import { openDatabase } from "./db.ts";
import { Store } from "./store.ts";
import { EventBus } from "./relay/events.ts";
import { RelayEngine } from "./relay/turns.ts";
import { handleChatCompletions } from "./routes/compat.ts";
import { HttpError } from "./errors.ts";

export interface CreateServerOptions {
  config: RelayConfig;
  fetchImpl?: typeof fetch;
  dbPath?: string;
  recoverInterrupted?: boolean;
}

export interface RelayServerApp {
  server: http.Server;
  store: Store;
  engine: RelayEngine;
  config: RelayConfig;
  close: () => Promise<void>;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded) return;
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(text).toString(),
  });
  res.end(text);
}

function sendError(res: ServerResponse, status: number, message: string, code = "error"): void {
  sendJson(res, status, {
    error: {
      message,
      type: code,
      code,
    },
  });
}

async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let failed = false;
    req.on("data", (chunk: Buffer) => {
      if (failed) return;
      total += chunk.length;
      if (total > maxBytes) {
        failed = true;
        req.resume();
        reject(new HttpError(413, `请求体超过上限（${maxBytes} 字节）`, "payload_too_large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (failed) return;
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          reject(new HttpError(400, "请求体必须是 JSON 对象", "invalid_request"));
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch {
        reject(new HttpError(400, "请求体不是合法 JSON", "invalid_request"));
      }
    });
    req.on("error", (e) => {
      if (!failed) reject(new HttpError(400, `读取请求体失败：${e.message}`, "invalid_request"));
    });
  });
}

export function createRelayServer(opts: CreateServerOptions): RelayServerApp {
  const config = opts.config;
  const db = openDatabase(opts.dbPath ?? config.server.dbPath);
  const store = new Store(db);
  const bus = new EventBus();
  const engine = new RelayEngine({ store, config, bus, fetchImpl: opts.fetchImpl });
  if (opts.recoverInterrupted !== false) {
    store.recoverInterrupted();
  }

  const server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
    void handleRequest(req, res).catch((e) => {
      const err = e as Error;
      if (res.headersSent) {
        try {
          res.end();
        } catch {
          /* ignore */
        }
        return;
      }
      if (e instanceof HttpError) {
        sendError(res, e.status, e.message, e.code);
      } else {
        sendError(res, 500, `服务器内部错误：${err?.message || String(e)}`, "internal_error");
      }
    });
  });

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method || "GET").toUpperCase();
    const url = new URL(req.url || "/", "http://localhost");
    const pathname = url.pathname.replace(/\/+$/, "") || "/";

    if (method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Aict-Client",
        "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
      });
      res.end();
      return;
    }

    if (method === "GET" && (pathname === "/health" || pathname === "/v1/health")) {
      sendJson(res, 200, { ok: true, version: "1.0.0", time: Date.now() });
      return;
    }

    const auth = authenticate(config, req.headers.authorization);
    if (!auth) {
      sendError(res, 401, "未授权：缺少或错误的 Bearer Token", "unauthorized");
      return;
    }

    if (method === "GET" && pathname === "/v1/models") {
      const data = Object.keys(config.models).map((id) => ({
        id,
        object: "model",
        created: 0,
        owned_by: "aict-relay",
      }));
      sendJson(res, 200, { object: "list", data });
      return;
    }

    if (method === "POST" && pathname === "/v1/chat/completions") {
      const body = await readJsonBody(req, config.server.maxBodyBytes);
      await handleChatCompletions(engine, body, res);
      return;
    }

    if (method === "POST" && pathname === "/v1/turns") {
      const body = await readJsonBody(req, config.server.maxBodyBytes);
      await engine.handleTurnRequest(body as TurnRequestBody, auth.owner, res);
      return;
    }

    if (method === "POST" && pathname === "/v1/sync/pull") {
      const body = await readJsonBody(req, config.server.maxBodyBytes);
      const rawConversations = body.conversations;
      if (!Array.isArray(rawConversations)) {
        throw new HttpError(400, "conversations 必须是数组", "invalid_request");
      }
      const conversations: SyncConversationRequest[] = rawConversations
        .filter((c) => c && typeof c === "object")
        .slice(0, 100)
        .map((c) => {
          const co = c as Record<string, unknown>;
          return {
            id: String(co.id ?? ""),
            sinceRevision: Math.max(0, Math.floor(Number(co.sinceRevision ?? 0) || 0)),
          };
        })
        .filter((c) => c.id);
      const limit = Math.max(1, Math.min(500, Math.floor(Number(body.limit ?? 100) || 100)));
      const result = store.syncPull(auth.owner, conversations, limit);
      sendJson(res, 200, result);
      return;
    }

    if (method === "GET" && pathname === "/v1/conversations") {
      sendJson(res, 200, { conversations: store.listAllConversationIds(auth.owner) });
      return;
    }

    if (pathname.startsWith("/v1/conversations/")) {
      const rawId = pathname.slice("/v1/conversations/".length);
      let id: string;
      try {
        id = decodeURIComponent(rawId);
      } catch {
        throw new HttpError(400, "会话 id 非法", "invalid_request");
      }
      if (!id) throw new HttpError(400, "缺少会话 id", "invalid_request");
      if (method === "GET") {
        const detail = store.getConversationDetail(auth.owner, id);
        if (!detail) throw new HttpError(404, "会话不存在", "not_found");
        sendJson(res, 200, detail);
        return;
      }
      if (method === "DELETE") {
        const deleted = store.deleteConversation(auth.owner, id);
        if (!deleted) throw new HttpError(404, "会话不存在", "not_found");
        sendJson(res, 200, { ok: true, deleted: id });
        return;
      }
    }

    throw new HttpError(404, `未找到接口：${method} ${pathname}`, "not_found");
  }

  const close = async (): Promise<void> => {
    await new Promise<void>((resolve) => {
      try {
        server.closeAllConnections?.();
      } catch {
        /* ignore */
      }
      server.close(() => resolve());
    });
    try {
      store.close();
    } catch {
      /* ignore */
    }
  };

  return { server, store, engine, config, close };
}
