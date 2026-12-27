import { normalizeConfig } from "../src/config.ts";
import { createRelayServer, type RelayServerApp } from "../src/server.ts";
import type { RelayConfig } from "../src/types.ts";

export const TEST_TOKEN = "test-token-123";
export const AUTH_HEADERS = {
  Authorization: `Bearer ${TEST_TOKEN}`,
  "Content-Type": "application/json",
};

export function makeTestConfig(overrides?: Partial<RelayConfig["server"]>): RelayConfig {
  return normalizeConfig({
    server: {
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      sseHeartbeatMs: 5000,
      upstreamConnectTimeoutMs: 3000,
      upstreamIdleTimeoutMs: 5000,
      maxBodyBytes: 1024 * 1024,
      maxConcurrentTurnsPerOwner: 5,
      ...(overrides || {}),
    },
    tokens: [{ token: TEST_TOKEN, owner: "tester", label: "test" }],
    defaultModel: "m1",
    models: {
      auto: { alias: "m1" },
      m1: {
        protocol: "openai-chat",
        baseUrl: "https://mock.local/v1",
        apiKey: "upstream-secret",
        model: "up-model",
      },
      claude: {
        protocol: "anthropic",
        baseUrl: "https://anthropic.mock",
        apiKey: "anthropic-secret",
        model: "claude-test",
        maxTokens: 2048,
      },
    },
  });
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function startTestApp(opts?: {
  fetchImpl?: typeof fetch;
  config?: RelayConfig;
  dbPath?: string;
  recoverInterrupted?: boolean;
}): Promise<{ app: RelayServerApp; baseUrl: string }> {
  const config = opts?.config ?? makeTestConfig();
  const app = createRelayServer({
    config,
    fetchImpl: opts?.fetchImpl,
    dbPath: opts?.dbPath,
    recoverInterrupted: opts?.recoverInterrupted ?? false,
  });
  await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const addr = app.server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return { app, baseUrl: `http://127.0.0.1:${port}/v1` };
}

export interface SseEvent {
  seq?: number;
  type?: string;
  [key: string]: unknown;
}

/** 读取完整 SSE 响应（读到流结束）。 */
export async function collectSse(resp: Response): Promise<SseEvent[]> {
  if (!resp.body) return [];
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const events: SseEvent[] = [];
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buffer.indexOf("\n\n")) >= 0) {
      const block = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      for (const line of block.split("\n")) {
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (!data) continue;
        try {
          events.push(JSON.parse(data) as SseEvent);
        } catch {
          /* ignore */
        }
      }
    }
  }
  return events;
}

export interface MockUpstreamChunk {
  text?: string;
  reasoning?: string;
  toolCalls?: Array<{ index: number; id?: string; name?: string; arguments?: string }>;
  finish?: string;
  usage?: Record<string, unknown>;
  delayMs?: number;
}

/** 生成 OpenAI Chat 兼容 SSE 响应。 */
export function openAiSseResponse(chunks: MockUpstreamChunk[], opts?: { done?: boolean }): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const c of chunks) {
        if (c.delayMs) await sleep(c.delayMs);
        const delta: Record<string, unknown> = {};
        if (c.text !== undefined) delta.content = c.text;
        if (c.reasoning !== undefined) delta.reasoning_content = c.reasoning;
        if (c.toolCalls) {
          delta.tool_calls = c.toolCalls.map((tc) => ({
            index: tc.index,
            id: tc.id,
            type: "function",
            function: { name: tc.name, arguments: tc.arguments },
          }));
        }
        const payload: Record<string, unknown> = {
          id: "chatcmpl-upstream",
          object: "chat.completion.chunk",
          created: 1,
          model: "up-model",
          choices: [{ index: 0, delta, finish_reason: c.finish ?? null }],
        };
        if (c.usage) payload.usage = c.usage;
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
      }
      if (opts?.done !== false) controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

export function makeTurnBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    purpose: "chat",
    clientId: "device-test",
    conversationId: "sess-1",
    turnId: "u1",
    requestId: "u1:1:hash1",
    round: 1,
    model: "m1",
    systemPrompt: "SYS",
    params: {},
    tools: [],
    messages: [{ id: "u1", role: "user", content: "你好" }],
    stream: true,
    ...overrides,
  };
}
