import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MAIN_JS_PATH = path.join(__dirname, "../client/main.js");
const MAIN_JS = fs.readFileSync(MAIN_JS_PATH, "utf8");

function loadPlugin() {
  const reg = { protocol: null, provider: null, hooks: {}, actions: {}, panels: {} };
  const AICT = {
    registerProtocol(def) {
      reg.protocol = def;
    },
    registerProvider(def) {
      reg.provider = def;
    },
    registerHook(name, fn) {
      reg.hooks[name] = fn;
    },
    registerAction(def) {
      reg.actions[def.id] = def;
    },
    registerPanelHandler(id, fn) {
      reg.panels[id] = fn;
    },
  };
  const sandbox = {
    AICT,
    console,
    Date,
    Math,
    JSON,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Error,
    parseInt,
    isNaN,
    isFinite,
    RegExp,
  };
  vm.createContext(sandbox);
  vm.runInContext(MAIN_JS, sandbox, { filename: "client/main.js" });
  return { reg, sandbox };
}

function createEnv(opts = {}) {
  const storage = new Map(Object.entries(opts.storage || {}));
  const sessions = new Map();
  if (opts.sessions) {
    for (const [id, s] of Object.entries(opts.sessions)) {
      sessions.set(id, JSON.parse(JSON.stringify(s)));
    }
  }
  const providers = opts.providers || [
    {
      id: "plugin_com_aict_chat_relay_relay",
      pluginId: "com.aict.chat.relay",
      pluginProtocolId: "relay",
      name: "AICT 中转",
      baseUrl: "http://relay.test/v1",
    },
  ];
  const apiKeys = new Map(
    providers.length > 0 ? [[providers[0].id, opts.token === undefined ? "relay-token" : opts.token]] : [],
  );
  const httpRequests = [];
  const sessionUpdates = [];
  const sessionCreates = [];
  const notifications = [];
  let httpHandler = opts.httpHandler || (() => ({ ok: false, error: "no handler" }));

  const ctx = {
    config: opts.config || {
      autoSyncOnReply: true,
      restoreMissingSessions: false,
      maxSyncConversations: 30,
    },
    storage: {
      get(k) {
        return storage.has(k) ? storage.get(k) : null;
      },
      set(k, v) {
        storage.set(k, String(v));
      },
      remove(k) {
        storage.delete(k);
      },
    },
    providers: {
      list() {
        return JSON.parse(JSON.stringify(providers));
      },
      getApiKey(id) {
        return apiKeys.get(id) || "";
      },
    },
    sessions: {
      get(id) {
        if (!sessions.has(id)) throw new Error("会话不存在：" + id);
        return JSON.parse(JSON.stringify(sessions.get(id)));
      },
      update(s) {
        sessionUpdates.push(JSON.parse(JSON.stringify(s)));
        const cur = sessions.get(s.id) || { id: s.id };
        sessions.set(s.id, { ...cur, ...JSON.parse(JSON.stringify(s)) });
        return { ok: true };
      },
      create(s) {
        sessionCreates.push(JSON.parse(JSON.stringify(s)));
        sessions.set(s.id, JSON.parse(JSON.stringify(s)));
        return { ok: true };
      },
      list() {
        return Array.from(sessions.values()).map((s) => ({ id: s.id, title: s.title || "" }));
      },
      remove(id) {
        sessions.delete(id);
        return { ok: true };
      },
    },
    http(req) {
      httpRequests.push(JSON.parse(JSON.stringify(req)));
      return httpHandler(req);
    },
    log() {},
    notify(msg) {
      notifications.push(String(msg));
    },
  };

  return {
    ctx,
    storage,
    sessions,
    sessionUpdates,
    sessionCreates,
    httpRequests,
    notifications,
    providers,
    apiKeys,
    setHttpHandler(fn) {
      httpHandler = fn;
    },
  };
}

function plain(v) {
  return JSON.parse(JSON.stringify(v));
}

function makeProtocolCtx(overrides = {}) {
  return {
    provider: { baseUrl: "http://relay.test/v1", name: "AICT 中转" },
    model: { id: "deepseek-chat", params: { temperature: 0.5 } },
    apiKey: "relay-token",
    systemPrompt: "SYS",
    history: [{ id: "u1", role: "user", content: "你好" }],
    tools: [],
    ...overrides,
  };
}

function makeSession(id, messages) {
  return {
    id,
    title: "对话",
    systemPrompt: "",
    createdAt: 1,
    updatedAt: 2,
    messages,
  };
}

function userMsg(id, content, extra = {}) {
  return {
    id,
    role: "USER",
    content,
    reasoning: "",
    processText: "",
    attachments: [],
    createdAt: 1,
    modelId: "",
    providerName: "",
    usage: null,
    error: null,
    stopped: false,
    toolCalls: [],
    toolRuns: [],
    ...extra,
  };
}

function assistantMsg(id, content, extra = {}) {
  return {
    id,
    role: "ASSISTANT",
    content,
    reasoning: "",
    processText: "",
    attachments: [],
    createdAt: 2,
    modelId: "",
    providerName: "",
    usage: null,
    error: null,
    stopped: false,
    toolCalls: [],
    toolRuns: [],
    ...extra,
  };
}

test("插件清单与注册：协议、提供商、钩子、动作、面板", () => {
  const plugin = loadPlugin();
  assert.equal(plugin.reg.protocol.id, "relay");
  assert.equal(typeof plugin.reg.protocol.buildRequest, "function");
  assert.equal(typeof plugin.reg.protocol.onEvent, "function");
  assert.equal(plugin.reg.provider.protocol, "plugin:relay");
  assert.equal(plugin.reg.provider.models[0].id, "auto");
  for (const h of ["beforeRequest", "onUserMessage", "onReply", "onError", "onSessionDelete"]) {
    assert.equal(typeof plugin.reg.hooks[h], "function", `missing hook ${h}`);
  }
  assert.ok(plugin.reg.actions.sync_now);
  assert.equal(plugin.reg.actions.sync_now.placement, "chat");
  assert.equal(typeof plugin.reg.panels.relay, "function");

  // 清单本身合法
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "../client/plugin.json"), "utf8"));
  assert.equal(manifest.id, "com.aict.chat.relay");
  assert.equal(manifest.runtime, "js");
  assert.ok(manifest.permissions.includes("providers"));
  assert.ok(manifest.permissions.includes("sessions"));
  assert.ok(manifest.panels.some((p) => p.id === "relay"));
});

test("buildRequest：会话/轮次/请求体/请求头/映射记录", () => {
  const plugin = loadPlugin();
  const session = makeSession("sess-1", [
    userMsg("u1", "旧问"),
    assistantMsg("a1", "旧答"),
    userMsg("u2", "新问"),
  ]);
  const env = createEnv({ sessions: { "sess-1": session } });
  plugin.reg.hooks.beforeRequest({ ...env.ctx, sessionId: "sess-1" });
  plugin.reg.hooks.onUserMessage({ ...env.ctx, sessionId: "sess-1", messageId: "u2" });

  const history = [
    { id: "u1", role: "user", content: "旧问" },
    { id: "a1", role: "assistant", content: "旧答" },
    { id: "u2", role: "user", content: "新问" },
  ];
  const built = plugin.reg.protocol.buildRequest(
    makeProtocolCtx({
      history,
      tools: [{ name: "draft", description: "草稿", parameters: { type: "object", properties: {} } }],
    }),
    env.ctx,
  );
  assert.equal(built.url, "http://relay.test/v1/turns");
  assert.equal(built.method, "POST");
  assert.equal(built.stream, true);
  assert.equal(built.headers.Authorization, "Bearer relay-token");
  assert.ok(built.headers["X-Aict-Client"].startsWith("dev_"));
  const body = JSON.parse(built.body);
  assert.equal(body.purpose, "chat");
  assert.equal(body.conversationId, "sess-1");
  assert.equal(body.turnId, "u2");
  assert.equal(body.round, 1);
  assert.ok(body.requestId.startsWith("u2:1:"));
  assert.equal(body.model, "deepseek-chat");
  assert.equal(body.systemPrompt, "SYS");
  assert.deepEqual(body.params, { temperature: 0.5 });
  assert.equal(body.tools.length, 1);
  assert.equal(body.messages.length, 3);
  assert.equal(body.messages[2].role, "user");
  assert.equal(body.messages[2].content, "新问");
  assert.equal(built.state.conversationId, "sess-1");
  assert.equal(built.state.turnId, "u2");

  const mapped = JSON.parse(env.storage.get("relay.sessions"));
  assert.ok(mapped["sess-1"]);
  assert.equal(mapped["sess-1"].lastRevision, 0);
});

test("buildRequest：标题请求识别为 purpose=title 且不带会话信息", () => {
  const plugin = loadPlugin();
  const env = createEnv({});
  plugin.reg.hooks.beforeRequest({ ...env.ctx, sessionId: "sess-title-stale" });
  const built = plugin.reg.protocol.buildRequest(
    makeProtocolCtx({
      systemPrompt: "你是会话标题生成器。根据对话内容生成一个简洁的中文标题。",
      history: [{ id: "tmp", role: "user", content: "请为以下对话生成标题" }],
      tools: [],
    }),
    env.ctx,
  );
  const body = JSON.parse(built.body);
  assert.equal(body.purpose, "title");
  assert.equal(body.conversationId, undefined);
  assert.equal(body.turnId, undefined);
  assert.equal(body.requestId, undefined);
  assert.equal(built.state.purpose, "title");
});

test("buildRequest：文本附件内联，二进制附件报错", () => {
  const plugin = loadPlugin();
  const env = createEnv({
    sessions: { "sess-1": makeSession("sess-1", [userMsg("u1", "看下文件")]) },
  });
  plugin.reg.hooks.beforeRequest({ ...env.ctx, sessionId: "sess-1" });
  plugin.reg.hooks.onUserMessage({ ...env.ctx, sessionId: "sess-1", messageId: "u1" });
  const history = [
    {
      id: "u1",
      role: "user",
      content: "看下文件",
      attachments: [{ type: "text", name: "a.txt", mime: "text/plain", path: "/tmp/a.txt", text: "文件内容" }],
    },
  ];
  const built = plugin.reg.protocol.buildRequest(makeProtocolCtx({ history }), env.ctx);
  const body = JSON.parse(built.body);
  assert.match(body.messages[0].content, /看下文件/);
  assert.match(body.messages[0].content, /<file name="a.txt">/);
  assert.match(body.messages[0].content, /文件内容/);

  const badHistory = [
    {
      id: "u1",
      role: "user",
      content: "看图",
      attachments: [{ type: "image", name: "a.png", mime: "image/png", path: "/tmp/a.png" }],
    },
  ];
  assert.throws(
    () => plugin.reg.protocol.buildRequest(makeProtocolCtx({ history: badHistory }), env.ctx),
    /暂不支持图片\/PDF\/音频\/视频/,
  );
});

test("buildRequest：草稿重试的 turnId 回退到真实会话用户消息；工具轮次 round 递增", () => {
  const plugin = loadPlugin();
  const env = createEnv({
    sessions: {
      "sess-1": makeSession("sess-1", [userMsg("u-real", "问题"), assistantMsg("a-local", "")]),
    },
  });
  plugin.reg.hooks.beforeRequest({ ...env.ctx, sessionId: "sess-1" });
  plugin.reg.hooks.onUserMessage({ ...env.ctx, sessionId: "sess-1", messageId: "u-real" });

  // 模拟草稿重试：history 末尾出现合成的 assistant 文本 + user nudge
  const draftHistory = [
    { id: "u-real", role: "user", content: "问题" },
    { id: "draft-attempt", role: "assistant", content: "普通文本" },
    { id: "nudge-user", role: "user", content: "请调用 reply 工具" },
  ];
  const builtDraft = plugin.reg.protocol.buildRequest(makeProtocolCtx({ history: draftHistory }), env.ctx);
  const draftBody = JSON.parse(builtDraft.body);
  assert.equal(draftBody.turnId, "u-real");
  assert.equal(draftBody.round, 1);

  // 工具轮次：真实用户消息后有一条带 toolCalls 的助手消息
  const toolHistory = [
    { id: "u-real", role: "user", content: "问题" },
    {
      id: "a-local",
      role: "assistant",
      content: "",
      toolCalls: [{ id: "call_1", name: "draft", arguments: '{"content":"x"}' }],
    },
  ];
  const builtRound2 = plugin.reg.protocol.buildRequest(makeProtocolCtx({ history: toolHistory }), env.ctx);
  const r2Body = JSON.parse(builtRound2.body);
  assert.equal(r2Body.turnId, "u-real");
  assert.equal(r2Body.round, 2);
  assert.ok(r2Body.requestId.startsWith("u-real:2:"));
  assert.equal(r2Body.messages[1].toolCalls[0].name, "draft");
});

test("onEvent：轻量事件映射、seq 去重、done/error 清理活跃会话", () => {
  const plugin = loadPlugin();
  const env = createEnv({
    sessions: { "sess-1": makeSession("sess-1", [userMsg("u1", "你好")]) },
  });
  plugin.reg.hooks.beforeRequest({ ...env.ctx, sessionId: "sess-1" });
  plugin.reg.hooks.onUserMessage({ ...env.ctx, sessionId: "sess-1", messageId: "u1" });
  const built = plugin.reg.protocol.buildRequest(makeProtocolCtx({}), env.ctx);
  let st = built.state;

  let r = plugin.reg.protocol.onEvent(JSON.stringify({ seq: 1, type: "text", delta: "你" }), st, env.ctx);
  st = r.state;
  assert.deepEqual(plain(r.events), [{ type: "text", delta: "你" }]);
  // 重复 seq 被忽略
  const dup = plugin.reg.protocol.onEvent(JSON.stringify({ seq: 1, type: "text", delta: "你" }), st, env.ctx);
  assert.deepEqual(plain(dup.events), []);
  // reasoning
  r = plugin.reg.protocol.onEvent(JSON.stringify({ seq: 2, type: "reasoning", delta: "思考" }), st, env.ctx);
  st = r.state;
  assert.deepEqual(plain(r.events), [{ type: "reasoning", delta: "思考" }]);
  // toolCalls
  r = plugin.reg.protocol.onEvent(
    JSON.stringify({ seq: 3, type: "toolCalls", calls: [{ id: "c1", name: "draft", arguments: "{}" }] }),
    st,
    env.ctx,
  );
  st = r.state;
  assert.equal(r.events[0].type, "toolCalls");
  assert.equal(r.events[0].calls[0].name, "draft");
  // usage
  r = plugin.reg.protocol.onEvent(
    JSON.stringify({
      seq: 4,
      type: "usage",
      usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7, reasoning_tokens: 1, cached_tokens: 2 },
    }),
    st,
    env.ctx,
  );
  st = r.state;
  assert.equal(r.events[0].usage.prompt_tokens, 3);
  // done
  r = plugin.reg.protocol.onEvent(JSON.stringify({ seq: 5, type: "done", finishReason: "stop" }), st, env.ctx);
  st = r.state;
  assert.deepEqual(plain(r.events), [{ type: "done", finishReason: "stop" }]);
  assert.equal(st.done, true);

  // 活动轮次已在 done 时清理，同步不会跳过该会话
  env.setHttpHandler(() => ({
    ok: true,
    status: 200,
    body: JSON.stringify({ conversations: [{ id: "sess-1", revision: 1, hasMore: false, turns: [] }] }),
  }));
  const summary = plugin.reg.actions.sync_now.run(env.ctx);
  assert.equal(typeof summary, "string");
  assert.equal(env.httpRequests.length, 1);

  // error 事件映射
  const errRes = plugin.reg.protocol.onEvent(
    JSON.stringify({ seq: 1, type: "error", message: "上游错误" }),
    { lastSeq: 0, done: false },
    env.ctx,
  );
  assert.deepEqual(plain(errRes.events), [{ type: "error", message: "上游错误" }]);
});

test("同步合并：离线失败的助手消息被服务器完整结果替换，且二次同步幂等", () => {
  const plugin = loadPlugin();
  const localSession = makeSession("sess-1", [
    userMsg("u1", "你好"),
    assistantMsg("local_a", "部分答复", {
      error: "插件协议网络请求失败：timeout",
      stopped: false,
    }),
  ]);
  const env = createEnv({
    sessions: { "sess-1": localSession },
    storage: {
      "relay.deviceId": "dev-test",
      "relay.sessions": JSON.stringify({ "sess-1": { lastRevision: 0, addedAt: 1 } }),
    },
  });
  const serverTurn = {
    turnId: "u1",
    userMessageId: "u1",
    status: "completed",
    model: "up-model",
    providerName: "deepseek-chat",
    revision: 5,
    updatedAt: 999,
    error: null,
    userMessage: { id: "u1", role: "user", content: "你好", createdAt: 1 },
    assistantMessages: [
      {
        id: "srv_msg_1",
        role: "assistant",
        assistantIndex: 0,
        content: "完整答复",
        reasoning: "思考过程",
        processText: "",
        toolCalls: [],
        toolRuns: [],
        usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7, reasoningTokens: 0, cachedTokens: 1 },
        model: "up-model",
        providerName: "deepseek-chat",
        error: null,
        status: "done",
        createdAt: 111,
        updatedAt: 222,
      },
    ],
  };
  const syncBody = JSON.stringify({
    serverTime: 1000,
    conversations: [{ id: "sess-1", revision: 5, hasMore: false, turns: [serverTurn] }],
  });
  env.setHttpHandler(() => ({ ok: true, status: 200, body: syncBody }));

  const res = plugin.reg.actions.sync_now.run(env.ctx);
  assert.equal(typeof res, "string");
  assert.match(res, /更新 1 轮/);
  assert.equal(env.httpRequests.length, 1);
  const req = env.httpRequests[0];
  assert.equal(req.url, "http://relay.test/v1/sync/pull");
  assert.equal(req.headers.Authorization, "Bearer relay-token");
  assert.equal(req.headers["X-Aict-Client"], "dev-test");
  const reqBody = JSON.parse(req.body);
  assert.deepEqual(reqBody.conversations, [{ id: "sess-1", sinceRevision: 0 }]);

  assert.equal(env.sessionUpdates.length, 1);
  const updatedMessages = env.sessionUpdates[0].messages;
  assert.equal(updatedMessages.length, 2);
  assert.equal(updatedMessages[0].content, "你好");
  assert.equal(updatedMessages[1].content, "完整答复");
  assert.equal(updatedMessages[1].reasoning, "思考过程");
  assert.equal(updatedMessages[1].error, null);
  assert.equal(updatedMessages[1].stopped, false);
  assert.equal(updatedMessages[1].role, "ASSISTANT");
  assert.equal(updatedMessages[1].usage.inputTokens, 3);
  assert.equal(updatedMessages[1].usage.cachedTokens, 1);
  assert.equal(updatedMessages[1].providerName, "deepseek-chat");
  const mappedAfter = JSON.parse(env.storage.get("relay.sessions"));
  assert.equal(mappedAfter["sess-1"].lastRevision, 5);

  // 二次同步：即使服务器再次返回同一 turn，也不应重复写会话
  const updatesBefore = env.sessionUpdates.length;
  plugin.reg.actions.sync_now.run(env.ctx);
  assert.equal(env.sessionUpdates.length, updatesBefore);
  assert.equal(JSON.parse(env.storage.get("relay.sessions"))["sess-1"].lastRevision, 5);
});

test("同步合并：本地缺失助手消息时按位置插入（不破坏后续用户消息）", () => {
  const plugin = loadPlugin();
  const env = createEnv({
    sessions: {
      "sess-1": makeSession("sess-1", [userMsg("u1", "第一问"), userMsg("u2", "第二问")]),
    },
    storage: { "relay.sessions": JSON.stringify({ "sess-1": { lastRevision: 0, addedAt: 1 } }) },
  });
  env.setHttpHandler(() => ({
    ok: true,
    status: 200,
    body: JSON.stringify({
      conversations: [
        {
          id: "sess-1",
          revision: 3,
          hasMore: false,
          turns: [
            {
              turnId: "u1",
              userMessageId: "u1",
              status: "completed",
              providerName: "m1",
              model: "up",
              error: null,
              assistantMessages: [
                { id: "srv_1", content: "第一答", reasoning: "", processText: "", toolCalls: [], toolRuns: [], createdAt: 10 },
              ],
            },
          ],
        },
      ],
    }),
  }));
  plugin.reg.actions.sync_now.run(env.ctx);
  assert.equal(env.sessionUpdates.length, 1);
  const msgs = env.sessionUpdates[0].messages;
  assert.equal(msgs.length, 3);
  assert.equal(msgs[0].id, "u1");
  assert.equal(msgs[1].role, "ASSISTANT");
  assert.equal(msgs[1].content, "第一答");
  assert.equal(msgs[2].id, "u2");
});

test("同步合并：failed/interrupted 只补缺，不覆盖本地更完整内容", () => {
  const plugin = loadPlugin();
  // 情况 A：本地已有更长内容且无错误 → 不被覆盖
  const envA = createEnv({
    sessions: {
      "sess-a": makeSession("sess-a", [userMsg("ua", "q"), assistantMsg("aa", "本地更完整的答复")]),
    },
    storage: { "relay.sessions": JSON.stringify({ "sess-a": { lastRevision: 0, addedAt: 1 } }) },
  });
  envA.setHttpHandler(() => ({
    ok: true,
    status: 200,
    body: JSON.stringify({
      conversations: [
        {
          id: "sess-a",
          revision: 2,
          hasMore: false,
          turns: [
            {
              turnId: "ua",
              userMessageId: "ua",
              status: "failed",
              error: "上游错误",
              assistantMessages: [{ id: "srv_a", content: "短", toolCalls: [], toolRuns: [] }],
            },
          ],
        },
      ],
    }),
  }));
  plugin.reg.actions.sync_now.run(envA.ctx);
  assert.equal(envA.sessionUpdates.length, 0);
  assert.equal(envA.sessions.get("sess-a").messages[1].content, "本地更完整的答复");
  // revision 仍推进，避免反复拉取
  assert.equal(JSON.parse(envA.storage.get("relay.sessions"))["sess-a"].lastRevision, 2);

  // 情况 B：本地是空/报错占位 → 填入服务端部分内容与错误
  const envB = createEnv({
    sessions: {
      "sess-b": makeSession("sess-b", [userMsg("ub", "q"), assistantMsg("ab", "", { error: "网络失败" })]),
    },
    storage: { "relay.sessions": JSON.stringify({ "sess-b": { lastRevision: 0, addedAt: 1 } }) },
  });
  envB.setHttpHandler(() => ({
    ok: true,
    status: 200,
    body: JSON.stringify({
      conversations: [
        {
          id: "sess-b",
          revision: 4,
          hasMore: false,
          turns: [
            {
              turnId: "ub",
              userMessageId: "ub",
              status: "interrupted",
              error: "服务器重启，生成中断",
              assistantMessages: [{ id: "srv_b", content: "半截内容", toolCalls: [], toolRuns: [] }],
            },
          ],
        },
      ],
    }),
  }));
  plugin.reg.actions.sync_now.run(envB.ctx);
  assert.equal(envB.sessionUpdates.length, 1);
  const msgB = envB.sessionUpdates[0].messages[1];
  assert.equal(msgB.content, "半截内容");
  assert.match(msgB.error, /重启/);
});

test("同步：活跃会话被跳过，结束后可正常拉取；面板与连接测试可用", () => {
  const plugin = loadPlugin();
  const env = createEnv({
    sessions: { "sess-1": makeSession("sess-1", [userMsg("u1", "你好")]) },
    storage: { "relay.sessions": JSON.stringify({ "sess-1": { lastRevision: 0, addedAt: 1 } }) },
  });
  plugin.reg.hooks.beforeRequest({ ...env.ctx, sessionId: "sess-1" });
  plugin.reg.hooks.onUserMessage({ ...env.ctx, sessionId: "sess-1", messageId: "u1" });
  const built = plugin.reg.protocol.buildRequest(makeProtocolCtx({}), env.ctx);

  // 活跃会话（刚发起请求、尚未收到 done）被跳过
  const skippedRes = plugin.reg.actions.sync_now.run(env.ctx);
  assert.match(skippedRes, /中转同步完成/);
  assert.equal(env.httpRequests.length, 0);

  // 收到 done 后不再跳过
  plugin.reg.protocol.onEvent(JSON.stringify({ seq: 1, type: "done", finishReason: "stop" }), built.state, env.ctx);
  env.setHttpHandler((req) => {
    if (req.url.endsWith("/health")) return { ok: true, status: 200, body: JSON.stringify({ ok: true }) };
    if (req.url.endsWith("/models")) {
      return { ok: true, status: 200, body: JSON.stringify({ object: "list", data: [{ id: "auto" }, { id: "m1" }] }) };
    }
    return { ok: true, status: 200, body: JSON.stringify({ conversations: [{ id: "sess-1", revision: 1, turns: [] }] }) };
  });
  const syncOut = plugin.reg.actions.sync_now.run(env.ctx);
  assert.match(syncOut, /中转同步完成/);
  assert.equal(env.httpRequests.length, 1);

  const status = plugin.reg.panels.relay("status", {}, env.ctx);
  assert.equal(status.configured, true);
  assert.equal(status.baseUrl, "http://relay.test/v1");
  assert.equal(status.tokenPresent, true);
  assert.equal(status.mappedSessions, 1);

  const testRes = plugin.reg.panels.relay("test_connection", {}, env.ctx);
  assert.equal(testRes.ok, true);
  assert.equal(testRes.healthOk, true);
  assert.equal(testRes.authOk, true);
  assert.deepEqual(plain(testRes.models), ["auto", "m1"]);

  const modelsRes = plugin.reg.panels.relay("list_models", {}, env.ctx);
  assert.equal(modelsRes.ok, true);
  assert.deepEqual(plain(modelsRes.models), ["auto", "m1"]);
});

test("同步：未配置提供商或 Token 时返回明确错误", () => {
  const plugin = loadPlugin();
  const env = createEnv({ providers: [] });
  const status = plugin.reg.panels.relay("status", {}, env.ctx);
  assert.equal(status.configured, false);
  const out = plugin.reg.actions.sync_now.run(env.ctx);
  assert.match(out, /未找到 AICT 中转提供商配置/);

  const env2 = createEnv({ token: "" });
  const out2 = plugin.reg.actions.sync_now.run(env2.ctx);
  assert.match(out2, /未配置中转 Token/);
});
