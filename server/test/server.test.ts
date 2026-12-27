import test from "node:test";
import assert from "node:assert/strict";
import {
  AUTH_HEADERS,
  collectSse,
  makeTestConfig,
  makeTurnBody,
  openAiSseResponse,
  sleep,
  startTestApp,
  type MockUpstreamChunk,
} from "./helpers.ts";

test("鉴权、模型列表与健康检查", async () => {
  const fetchImpl = async () => openAiSseResponse([]);
  const { app, baseUrl } = await startTestApp({ fetchImpl });
  try {
    const health = await fetch(baseUrl + "/health");
    assert.equal(health.status, 200);
    const healthJson = (await health.json()) as Record<string, unknown>;
    assert.equal(healthJson.ok, true);

    const noAuth = await fetch(baseUrl + "/models");
    assert.equal(noAuth.status, 401);

    const badAuth = await fetch(baseUrl + "/models", { headers: { Authorization: "Bearer wrong" } });
    assert.equal(badAuth.status, 401);

    const models = await fetch(baseUrl + "/models", { headers: AUTH_HEADERS });
    assert.equal(models.status, 200);
    const modelsJson = (await models.json()) as { data: Array<{ id: string }> };
    const ids = modelsJson.data.map((m) => m.id).sort();
    assert.deepEqual(ids, ["auto", "claude", "m1"]);
  } finally {
    await app.close();
  }
});

test("普通文本流式对话、落库与同步拉取", async () => {
  const upstreamRequests: Array<Record<string, unknown>> = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    assert.equal(String(url), "https://mock.local/v1/chat/completions");
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    upstreamRequests.push(body);
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("authorization"), "Bearer upstream-secret");
    return openAiSseResponse([
      { reasoning: "先想" },
      { text: "你" },
      { text: "好" },
      { finish: "stop" },
      {
        usage: {
          prompt_tokens: 10,
          completion_tokens: 5,
          total_tokens: 15,
          completion_tokens_details: { reasoning_tokens: 2 },
          prompt_tokens_details: { cached_tokens: 1 },
        },
      },
    ]);
  };
  const { app, baseUrl } = await startTestApp({ fetchImpl });
  try {
    const resp = await fetch(baseUrl + "/turns", {
      method: "POST",
      headers: AUTH_HEADERS,
      body: JSON.stringify(makeTurnBody()),
    });
    assert.equal(resp.status, 200);
    assert.match(resp.headers.get("content-type") || "", /text\/event-stream/);
    const events = await collectSse(resp);
    const types = events.map((e) => e.type);
    assert.ok(types.includes("reasoning"));
    assert.equal(types.filter((t) => t === "text").length, 2);
    assert.ok(types.includes("usage"));
    const done = events.find((e) => e.type === "done");
    assert.ok(done);
    assert.equal(done?.finishReason, "stop");
    // seq 严格递增
    const seqs = events.map((e) => Number(e.seq));
    for (let i = 1; i < seqs.length; i++) assert.ok(seqs[i] > seqs[i - 1]);

    // 验证上游请求转换
    assert.equal(upstreamRequests.length, 1);
    const up = upstreamRequests[0];
    assert.equal(up.model, "up-model");
    assert.equal(up.stream, true);
    const upMessages = up.messages as Array<Record<string, unknown>>;
    assert.equal(upMessages[0].role, "system");
    assert.equal(upMessages[0].content, "SYS");
    assert.equal(upMessages[1].role, "user");
    assert.equal(upMessages[1].content, "你好");

    // 同步拉取
    const sync = await fetch(baseUrl + "/sync/pull", {
      method: "POST",
      headers: AUTH_HEADERS,
      body: JSON.stringify({ deviceId: "d1", conversations: [{ id: "sess-1", sinceRevision: 0 }] }),
    });
    assert.equal(sync.status, 200);
    const syncJson = (await sync.json()) as {
      conversations: Array<{
        id: string;
        revision: number;
        hasMore: boolean;
        turns: Array<Record<string, unknown>>;
      }>;
    };
    const conv = syncJson.conversations[0];
    assert.equal(conv.id, "sess-1");
    assert.ok(conv.revision > 0);
    assert.equal(conv.hasMore, false);
    assert.equal(conv.turns.length, 1);
    const turn = conv.turns[0];
    assert.equal(turn.status, "completed");
    const assistants = turn.assistantMessages as Array<Record<string, unknown>>;
    assert.equal(assistants.length, 1);
    assert.equal(assistants[0].content, "你好");
    assert.equal(assistants[0].reasoning, "先想");
    assert.equal(assistants[0].model, "up-model");
    const usage = assistants[0].usage as Record<string, number>;
    assert.equal(usage.inputTokens, 10);
    assert.equal(usage.outputTokens, 5);
    assert.equal(usage.totalTokens, 15);
    assert.equal(usage.reasoningTokens, 2);
    assert.equal(usage.cachedTokens, 1);

    // 再次同步（sinceRevision=当前）不应返回旧 turn
    const sync2 = await fetch(baseUrl + "/sync/pull", {
      method: "POST",
      headers: AUTH_HEADERS,
      body: JSON.stringify({
        deviceId: "d1",
        conversations: [{ id: "sess-1", sinceRevision: conv.revision }],
      }),
    });
    const sync2Json = (await sync2.json()) as {
      conversations: Array<{ turns: unknown[]; revision: number }>;
    };
    assert.equal(sync2Json.conversations[0].turns.length, 0);
    assert.equal(sync2Json.conversations[0].revision, conv.revision);

    // 会话详情与删除
    const detail = await fetch(baseUrl + "/conversations/sess-1", { headers: AUTH_HEADERS });
    assert.equal(detail.status, 200);
    const del = await fetch(baseUrl + "/conversations/sess-1", {
      method: "DELETE",
      headers: AUTH_HEADERS,
    });
    assert.equal(del.status, 200);
    const detailAfter = await fetch(baseUrl + "/conversations/sess-1", { headers: AUTH_HEADERS });
    assert.equal(detailAfter.status, 404);
  } finally {
    await app.close();
  }
});

test("标题请求与 OpenAI 兼容接口不落库", async () => {
  const fetchImpl: typeof fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    if (String(url).endsWith("/chat/completions")) {
      const msgs = (body.messages ?? []) as Array<Record<string, unknown>>;
      const lastUser = [...msgs].reverse().find((m) => m.role === "user");
      const isNonStreamCase = String(lastUser?.content ?? "").includes("非流式");
      return openAiSseResponse([{ text: isNonStreamCase ? "非流式摘要" : "标题" }, { finish: "stop" }]);
    }
    throw new Error(`unexpected url ${String(url)}`);
  };
  const { app, baseUrl } = await startTestApp({ fetchImpl });
  try {
    // 标题请求（purpose=title）
    const titleResp = await fetch(baseUrl + "/turns", {
      method: "POST",
      headers: AUTH_HEADERS,
      body: JSON.stringify({
        version: 1,
        purpose: "title",
        model: "m1",
        systemPrompt: "你是会话标题生成器。根据对话内容生成一个简洁的中文标题。",
        messages: [{ id: "t1", role: "user", content: "请为以下对话生成标题" }],
        stream: true,
      }),
    });
    assert.equal(titleResp.status, 200);
    const titleEvents = await collectSse(titleResp);
    assert.ok(titleEvents.some((e) => e.type === "text" && e.delta === "标题"));
    assert.ok(titleEvents.some((e) => e.type === "done"));

    const convList = await fetch(baseUrl + "/conversations", { headers: AUTH_HEADERS });
    const convListJson = (await convList.json()) as { conversations: string[] };
    assert.deepEqual(convListJson.conversations, []);

    // 兼容接口（流式，模拟自动摘要）
    const compatResp = await fetch(baseUrl + "/chat/completions", {
      method: "POST",
      headers: AUTH_HEADERS,
      body: JSON.stringify({
        model: "m1",
        stream: true,
        messages: [
          { role: "system", content: "摘要系统提示" },
          { role: "user", content: "请压缩以下历史" },
        ],
      }),
    });
    assert.equal(compatResp.status, 200);
    const compatText = await compatResp.text();
    assert.match(compatText, /"content":"标题"/);
    assert.match(compatText, /data: \[DONE\]/);

    // 兼容接口（非流式）
    const compatResp2 = await fetch(baseUrl + "/chat/completions", {
      method: "POST",
      headers: AUTH_HEADERS,
      body: JSON.stringify({
        model: "m1",
        stream: false,
        messages: [{ role: "user", content: "请压缩（非流式）" }],
      }),
    });
    assert.equal(compatResp2.status, 200);
    const compatJson2 = (await compatResp2.json()) as {
      choices: Array<{ message: Record<string, unknown> }>;
    };
    assert.equal(compatJson2.choices[0].message.content, "非流式摘要");

    const convList2 = await fetch(baseUrl + "/conversations", { headers: AUTH_HEADERS });
    const convListJson2 = (await convList2.json()) as { conversations: string[] };
    assert.deepEqual(convListJson2.conversations, []);
  } finally {
    await app.close();
  }
});

test("客户端断连后服务器继续生成，同步可补齐，重复 requestId 幂等重放", async () => {
  let upstreamCalls = 0;
  const fetchImpl: typeof fetch = async () => {
    upstreamCalls++;
    const chunks: MockUpstreamChunk[] = [
      { text: "部" },
      { text: "分", delayMs: 150 },
      { text: "完成", delayMs: 150, finish: "stop" },
    ];
    return openAiSseResponse(chunks);
  };
  const { app, baseUrl } = await startTestApp({ fetchImpl });
  try {
    const controller = new AbortController();
    const resp = await fetch(baseUrl + "/turns", {
      method: "POST",
      headers: AUTH_HEADERS,
      body: JSON.stringify(makeTurnBody()),
      signal: controller.signal,
    });
    assert.equal(resp.status, 200);
    const reader = resp.body!.getReader();
    const firstChunk = await reader.read();
    assert.equal(firstChunk.done, false);
    controller.abort();
    await sleep(700);

    const sync = await fetch(baseUrl + "/sync/pull", {
      method: "POST",
      headers: AUTH_HEADERS,
      body: JSON.stringify({ conversations: [{ id: "sess-1", sinceRevision: 0 }] }),
    });
    const syncJson = (await sync.json()) as {
      conversations: Array<{ revision: number; turns: Array<Record<string, unknown>> }>;
    };
    const turn = syncJson.conversations[0].turns[0];
    assert.equal(turn.status, "completed");
    const assistants = turn.assistantMessages as Array<Record<string, unknown>>;
    assert.equal(assistants[0].content, "部分完成");
    assert.equal(upstreamCalls, 1);

    // 重复相同 requestId：重放事件，不重复调用上游
    const replayResp = await fetch(baseUrl + "/turns", {
      method: "POST",
      headers: AUTH_HEADERS,
      body: JSON.stringify(makeTurnBody()),
    });
    assert.equal(replayResp.status, 200);
    const replayEvents = await collectSse(replayResp);
    assert.equal(upstreamCalls, 1);
    const text = replayEvents
      .filter((e) => e.type === "text")
      .map((e) => String(e.delta))
      .join("");
    assert.equal(text, "部分完成");
    assert.ok(replayEvents.some((e) => e.type === "done"));
  } finally {
    await app.close();
  }
});

test("工具轮次：awaiting_client → 第二轮带 toolRuns 完成，保留两条助手消息", async () => {
  const upstreamBodies: Array<Record<string, unknown>> = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    upstreamBodies.push(body);
    if (upstreamBodies.length === 1) {
      return openAiSseResponse([
        {
          toolCalls: [
            { index: 0, id: "call_1", name: "websearch", arguments: '{"query":"x"}' },
          ],
          finish: "tool_calls",
        },
      ]);
    }
    return openAiSseResponse([{ text: "答案" }, { finish: "stop" }]);
  };
  const { app, baseUrl } = await startTestApp({ fetchImpl });
  try {
    const tools = [
      { name: "websearch", description: "搜索", parameters: { type: "object", properties: { query: { type: "string" } } } },
    ];
    // 第一轮：模型请求工具
    const round1 = await fetch(baseUrl + "/turns", {
      method: "POST",
      headers: AUTH_HEADERS,
      body: JSON.stringify(makeTurnBody({ tools, requestId: "u1:1:h1" })),
    });
    assert.equal(round1.status, 200);
    const events1 = await collectSse(round1);
    const tcEvent = events1.find((e) => e.type === "toolCalls");
    assert.ok(tcEvent);
    assert.equal((tcEvent!.calls as Array<Record<string, unknown>>)[0].name, "websearch");
    const done1 = events1.find((e) => e.type === "done");
    assert.equal(done1?.finishReason, "tool_calls");

    const sync1 = await fetch(baseUrl + "/sync/pull", {
      method: "POST",
      headers: AUTH_HEADERS,
      body: JSON.stringify({ conversations: [{ id: "sess-1", sinceRevision: 0 }] }),
    });
    const sync1Json = (await sync1.json()) as {
      conversations: Array<{ revision: number; turns: Array<Record<string, unknown>> }>;
    };
    const turn1 = sync1Json.conversations[0].turns[0];
    assert.equal(turn1.status, "awaiting_client");
    assert.equal((turn1.assistantMessages as Array<Record<string, unknown>>).length, 1);

    // 第二轮：客户端带工具调用与工具结果
    const round2 = await fetch(baseUrl + "/turns", {
      method: "POST",
      headers: AUTH_HEADERS,
      body: JSON.stringify(
        makeTurnBody({
          tools,
          round: 2,
          requestId: "u1:2:h2",
          messages: [
            { id: "u1", role: "user", content: "你好" },
            {
              id: "local_a1",
              role: "assistant",
              content: "",
              toolCalls: [{ id: "call_1", name: "websearch", arguments: '{"query":"x"}' }],
              toolRuns: [
                {
                  id: "call_1",
                  name: "websearch",
                  arguments: '{"query":"x"}',
                  status: "done",
                  result: "搜索结果",
                },
              ],
            },
          ],
        }),
      ),
    });
    assert.equal(round2.status, 200);
    const events2 = await collectSse(round2);
    assert.ok(events2.some((e) => e.type === "text" && e.delta === "答案"));
    assert.ok(events2.some((e) => e.type === "done" && e.finishReason === "stop"));

    // 上游第二轮应看到 assistant tool_calls + tool 结果
    assert.equal(upstreamBodies.length, 2);
    const upMessages = upstreamBodies[1].messages as Array<Record<string, unknown>>;
    const assistantMsg = upMessages.find((m) => m.role === "assistant" && Array.isArray(m.tool_calls));
    assert.ok(assistantMsg);
    const toolMsg = upMessages.find((m) => m.role === "tool");
    assert.ok(toolMsg);
    assert.equal(toolMsg?.tool_call_id, "call_1");
    assert.equal(toolMsg?.content, "搜索结果");

    const sync2 = await fetch(baseUrl + "/sync/pull", {
      method: "POST",
      headers: AUTH_HEADERS,
      body: JSON.stringify({ conversations: [{ id: "sess-1", sinceRevision: 0 }] }),
    });
    const sync2Json = (await sync2.json()) as {
      conversations: Array<{ turns: Array<Record<string, unknown>> }>;
    };
    const turn2 = sync2Json.conversations[0].turns[0];
    assert.equal(turn2.status, "completed");
    const assistants = turn2.assistantMessages as Array<Record<string, unknown>>;
    assert.equal(assistants.length, 2);
    assert.equal((assistants[0].toolCalls as unknown[]).length, 1);
    assert.equal((assistants[0].toolRuns as Array<Record<string, unknown>>)[0].resultText, "搜索结果");
    assert.equal(assistants[1].content, "答案");
  } finally {
    await app.close();
  }
});

test("draft → reply 工作流：最终正文取自 reply 工具参数", async () => {
  const fetchImpl: typeof fetch = async () =>
    openAiSseResponse([
      { text: "工作过程" },
      {
        toolCalls: [
          { index: 0, id: "r1", name: "reply", arguments: JSON.stringify({ content: "最终答复正文" }) },
        ],
        finish: "tool_calls",
      },
    ]);
  const { app, baseUrl } = await startTestApp({ fetchImpl });
  try {
    const tools = [{ name: "draft" }, { name: "reply" }];
    const resp = await fetch(baseUrl + "/turns", {
      method: "POST",
      headers: AUTH_HEADERS,
      body: JSON.stringify(makeTurnBody({ tools })),
    });
    assert.equal(resp.status, 200);
    const events = await collectSse(resp);
    assert.ok(events.some((e) => e.type === "text" && e.delta === "工作过程"));
    assert.ok(events.some((e) => e.type === "toolCalls"));
    assert.ok(events.some((e) => e.type === "done" && e.finishReason === "stop"));

    const sync = await fetch(baseUrl + "/sync/pull", {
      method: "POST",
      headers: AUTH_HEADERS,
      body: JSON.stringify({ conversations: [{ id: "sess-1", sinceRevision: 0 }] }),
    });
    const syncJson = (await sync.json()) as {
      conversations: Array<{ turns: Array<Record<string, unknown>> }>;
    };
    const turn = syncJson.conversations[0].turns[0];
    assert.equal(turn.status, "completed");
    const assistants = turn.assistantMessages as Array<Record<string, unknown>>;
    assert.equal(assistants[0].content, "最终答复正文");
    assert.equal(assistants[0].processText, "工作过程");
  } finally {
    await app.close();
  }
});

test("同一 turn 已有流式请求时返回 409", async () => {
  const fetchImpl: typeof fetch = async () =>
    openAiSseResponse([{ text: "慢" }, { text: "流", delayMs: 400, finish: "stop" }]);
  const { app, baseUrl } = await startTestApp({ fetchImpl });
  try {
    const first = fetch(baseUrl + "/turns", {
      method: "POST",
      headers: AUTH_HEADERS,
      body: JSON.stringify(makeTurnBody({ requestId: "u1:1:a" })),
    });
    // 等首请求建立
    await sleep(80);
    const second = await fetch(baseUrl + "/turns", {
      method: "POST",
      headers: AUTH_HEADERS,
      body: JSON.stringify(makeTurnBody({ requestId: "u1:1:b" })),
    });
    assert.equal(second.status, 409);
    const firstResp = await first;
    await collectSse(firstResp);
  } finally {
    await app.close();
  }
});

test("启动恢复：重启后 streaming 请求标记为 interrupted 且保留部分内容", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const pathMod = await import("node:path");
  const dir = mkdtempSync(pathMod.join(tmpdir(), "aict-relay-test-"));
  const dbPath = pathMod.join(dir, "relay.sqlite");
  try {
    const config = makeTestConfig({ dbPath });
    const app1 = (await startTestApp({ config, dbPath, fetchImpl: async () => openAiSseResponse([]) })).app;
    const store = app1.store;
    const conv = store.ensureConversation("tester", "sess-restart", "up-model");
    store.ensureUserMessage(conv.conversation_id, "u-restart", "你好");
    store.upsertClientMessages(conv, [{ id: "u-restart", role: "user", content: "你好" }], "u-restart");
    const row = store.prepareAssistantRow(conv, "u-restart", 0, "up-model", "m1");
    store.updateAssistant(row.message_id, { content: "半截内容" });
    store.ensureTurn(conv.conversation_id, "u-restart", "u-restart", "up-model", "m1");
    store.createRequest({
      requestId: "u-restart:1:x",
      conversationId: conv.conversation_id,
      turnId: "u-restart",
      round: 1,
      assistantMessageId: row.message_id,
      model: "up-model",
    });
    await app1.close();

    const { baseUrl, app: app2 } = await startTestApp({
      config,
      dbPath,
      recoverInterrupted: true,
      fetchImpl: async () => openAiSseResponse([]),
    });
    try {
      const sync = await fetch(baseUrl + "/sync/pull", {
        method: "POST",
        headers: AUTH_HEADERS,
        body: JSON.stringify({ conversations: [{ id: "sess-restart", sinceRevision: 0 }] }),
      });
      const syncJson = (await sync.json()) as {
        conversations: Array<{ turns: Array<Record<string, unknown>> }>;
      };
      const turn = syncJson.conversations[0].turns[0];
      assert.equal(turn.status, "interrupted");
      const assistants = turn.assistantMessages as Array<Record<string, unknown>>;
      assert.equal(assistants[0].content, "半截内容");
      assert.match(String(assistants[0].error), /重启/);
    } finally {
      await app2.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
