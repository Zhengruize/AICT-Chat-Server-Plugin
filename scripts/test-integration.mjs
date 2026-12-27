import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const MAIN_JS = fs.readFileSync(path.join(ROOT, "client/main.js"), "utf8");
const TOKEN = "integration-token";

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function loadPlugin() {
  const reg = { protocol: null, provider: null, hooks: {}, actions: {}, panels: {} };
  const AICT = {
    registerProtocol(def) { reg.protocol = def; },
    registerProvider(def) { reg.provider = def; },
    registerHook(name, fn) { reg.hooks[name] = fn; },
    registerAction(def) { reg.actions[def.id] = def; },
    registerPanelHandler(id, fn) { reg.panels[id] = fn; },
  };
  const sandbox = { AICT, console, Date, Math, JSON, Object, Array, String, Number, Boolean, Error, parseInt, isNaN, isFinite, RegExp };
  vm.createContext(sandbox);
  vm.runInContext(MAIN_JS, sandbox, { filename: "client/main.js" });
  return { reg };
}

/** 用 curl 模拟 AICT 宿主同步阻塞的 ctx.http（真实网络请求，走独立子进程服务器避免阻塞事件循环）。 */
function syncHttp(req) {
  const headers = req.headers || {};
  const args = ["-sS", "-X", req.method || "GET", "-w", "\n%{http_code}", "-m", String(Math.ceil((req.timeoutMs || 15000) / 1000))];
  for (const [k, v] of Object.entries(headers)) args.push("-H", `${k}: ${v}`);
  if (req.method && req.method !== "GET") args.push("--data-binary", "@-");
  args.push(req.url);
  const r = spawnSync("curl", args, {
    input: req.body === undefined ? "" : String(req.body),
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
  });
  if (r.error || r.status !== 0) return { ok: false, error: String(r.error || r.stderr || "curl failed") };
  const out = r.stdout || "";
  const idx = out.lastIndexOf("\n");
  const body = idx >= 0 ? out.slice(0, idx) : out;
  const status = idx >= 0 ? parseInt(out.slice(idx + 1), 10) : 200;
  return { ok: true, status, body, headers: {} };
}

function makeClientEnv(baseUrl, session) {
  const storage = new Map();
  const sessions = new Map([[session.id, JSON.parse(JSON.stringify(session))]]);
  const sessionUpdates = [];
  const providers = [
    { id: "plugin_com_aict_chat_relay_relay", pluginId: "com.aict.chat.relay", pluginProtocolId: "relay", name: "AICT 中转", baseUrl: baseUrl + "/v1" },
  ];
  const ctx = {
    config: { autoSyncOnReply: true, restoreMissingSessions: false, maxSyncConversations: 30 },
    storage: {
      get(k) { return storage.has(k) ? storage.get(k) : null; },
      set(k, v) { storage.set(k, String(v)); },
      remove(k) { storage.delete(k); },
    },
    providers: {
      list() { return JSON.parse(JSON.stringify(providers)); },
      getApiKey() { return TOKEN; },
    },
    sessions: {
      get(id) {
        if (!sessions.has(id)) throw new Error("会话不存在");
        return JSON.parse(JSON.stringify(sessions.get(id)));
      },
      update(s) {
        sessionUpdates.push(JSON.parse(JSON.stringify(s)));
        const cur = sessions.get(s.id) || { id: s.id };
        sessions.set(s.id, { ...cur, ...JSON.parse(JSON.stringify(s)) });
        return { ok: true };
      },
      create(s) { sessions.set(s.id, JSON.parse(JSON.stringify(s))); return { ok: true }; },
      list() { return Array.from(sessions.values()); },
      remove(id) { sessions.delete(id); return { ok: true }; },
    },
    http(req) { return syncHttp(req); },
    log() {},
    notify() {},
  };
  return { ctx, storage, sessions, sessionUpdates, providers };
}

function aictUser(id, content) {
  return {
    id, role: "USER", content, reasoning: "", processText: "", attachments: [],
    createdAt: Date.now(), modelId: "", providerName: "", usage: null, error: null, stopped: false,
    toolCalls: [], toolRuns: [], turnDurationMs: 0,
  };
}

function aictAssistant(id, content, extra = {}) {
  return {
    id, role: "ASSISTANT", content, reasoning: "", processText: "", attachments: [],
    createdAt: Date.now(), modelId: "", providerName: "", usage: null, error: null, stopped: false,
    toolCalls: [], toolRuns: [], turnDurationMs: 0, ...extra,
  };
}

/** 本地 Mock 上游（真实 HTTP 服务器，供独立子进程中转服务器调用）。 */
async function startMockUpstream(responder) {
  const port = await getFreePort();
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      } catch {
        body = {};
      }
      const scenario = responder(body, req);
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" });
      let closed = false;
      res.on("close", () => { closed = true; });
      for (const c of scenario) {
        if (closed) break;
        if (c.delayMs) await sleep(c.delayMs);
        if (closed) break;
        const payload = {
          id: "chatcmpl-mock",
          object: "chat.completion.chunk",
          model: "up-model",
          choices: [{ index: 0, delta: c.delta || {}, finish_reason: c.finish ?? null }],
        };
        if (c.usage) payload.usage = c.usage;
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      }
      if (!closed) {
        res.write("data: [DONE]\n\n");
        res.end();
      }
    });
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  return { server, port, baseUrl: `http://127.0.0.1:${port}/v1` };
}

/** 以独立子进程启动真实中转服务器（server/src/index.ts），避免同步 ctx.http 阻塞测试进程事件循环。 */
async function startRelayChild(mockUpstreamBaseUrl) {
  const port = await getFreePort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aict-relay-e2e-"));
  const dbPath = path.join(dir, "relay.sqlite");
  const configPath = path.join(dir, "config.json");
  const config = {
    server: {
      host: "127.0.0.1",
      port,
      dbPath,
      sseHeartbeatMs: 5000,
      upstreamConnectTimeoutMs: 3000,
      upstreamIdleTimeoutMs: 5000,
      maxBodyBytes: 1024 * 1024,
      maxConcurrentTurnsPerOwner: 5,
    },
    tokens: [{ token: TOKEN, owner: "e2e" }],
    defaultModel: "m1",
    models: {
      m1: {
        protocol: "openai-chat",
        baseUrl: mockUpstreamBaseUrl,
        apiKey: "up-key",
        model: "up-model",
      },
    },
  };
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
  const child = spawn(process.execPath, [path.join(ROOT, "server/src/index.ts"), configPath], {
    cwd: ROOT,
    env: { ...process.env, RELAY_CONFIG: configPath },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += String(d); });
  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`relay server exited early: ${stderr}`);
    try {
      const r = await fetch(baseUrl + "/health");
      if (r.ok) break;
    } catch {
      /* not ready */
    }
    await sleep(100);
  }
  if (Date.now() >= deadline) {
    child.kill("SIGKILL");
    throw new Error(`relay server start timeout: ${stderr}`);
  }
  return {
    baseUrl,
    child,
    cleanup: async () => {
      try {
        child.kill("SIGTERM");
        await sleep(80);
        if (child.exitCode === null) child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** 模拟 AICT 宿主执行一次自定义协议请求：buildRequest → HTTP SSE → onEvent。 */
async function runHostTurn(plugin, env, sessionId, history, options = {}) {
  plugin.reg.hooks.beforeRequest({ ...env.ctx, sessionId });
  const built = plugin.reg.protocol.buildRequest(
    {
      provider: { baseUrl: env.providers[0].baseUrl, name: "AICT 中转" },
      model: { id: "m1", params: {} },
      apiKey: TOKEN,
      systemPrompt: "SYS",
      history,
      tools: [],
    },
    env.ctx,
  );
  const fetchOpts = { method: built.method, headers: built.headers, body: built.body };
  if (options.signal) fetchOpts.signal = options.signal;
  const resp = await fetch(built.url, fetchOpts);
  assert.equal(resp.status, 200);
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let state = built.state;
  const events = [];
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        for (const line of block.split("\n")) {
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (!data) continue;
          const r = plugin.reg.protocol.onEvent(data, state, env.ctx);
          state = r.state;
          for (const ev of r.events) events.push(ev);
        }
      }
      if (options.onFirstData) {
        const cb = options.onFirstData;
        options.onFirstData = null;
        cb();
      }
    }
  } catch (e) {
    if (!options.signal || !options.signal.aborted) throw e;
  }
  return { built, state, events };
}

test("端到端：客户端插件 → 真实中转服务器子进程 → Mock 上游 → 在线流式 → 同步", async () => {
  const mock = await startMockUpstream(() => [
    { delta: { reasoning_content: "先想" } },
    { delta: { content: "你好" } },
    { delta: { content: "世界" }, finish: "stop" },
    { usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } },
  ]);
  const relay = await startRelayChild(mock.baseUrl);
  try {
    const plugin = loadPlugin();
    const user = aictUser("u-e2e", "问个问题");
    const env = makeClientEnv(relay.baseUrl, { id: "sess-e2e", title: "E2E", messages: [user] });
    plugin.reg.hooks.onUserMessage({ ...env.ctx, sessionId: "sess-e2e", messageId: "u-e2e" });

    const { built, events } = await runHostTurn(plugin, env, "sess-e2e", [
      { id: "u-e2e", role: "user", content: "问个问题" },
    ]);
    assert.equal(built.url, relay.baseUrl + "/v1/turns");
    const text = events.filter((e) => e.type === "text").map((e) => e.delta).join("");
    const reasoning = events.filter((e) => e.type === "reasoning").map((e) => e.delta).join("");
    assert.equal(text, "你好世界");
    assert.equal(reasoning, "先想");
    assert.ok(events.some((e) => e.type === "usage" && e.usage.prompt_tokens === 5));
    assert.ok(events.some((e) => e.type === "done"));

    // 模拟 AICT 本地已写入的助手占位消息
    const sess = env.sessions.get("sess-e2e");
    sess.messages.push(aictAssistant("local-a", "你好世界", { reasoning: "先想" }));
    env.sessions.set("sess-e2e", sess);

    const out = plugin.reg.actions.sync_now.run(env.ctx);
    assert.match(out, /中转同步完成/);
    const after = env.sessions.get("sess-e2e");
    assert.equal(after.messages.length, 2);
    assert.equal(after.messages[1].content, "你好世界");
    assert.equal(after.messages[1].reasoning, "先想");
    assert.equal(after.messages[1].error, null);
    assert.equal(after.messages[1].providerName, "m1");

    const status = plugin.reg.panels.relay("status", {}, env.ctx);
    assert.equal(status.configured, true);
    assert.equal(status.mappedSessions, 1);
    const tc = plugin.reg.panels.relay("test_connection", {}, env.ctx);
    assert.equal(tc.ok, true);
    assert.deepEqual(JSON.parse(JSON.stringify(tc.models)), ["m1"]);
  } finally {
    await relay.cleanup();
    await new Promise((resolve) => mock.server.close(resolve));
  }
});

test("端到端：离线断连 mid-stream → 服务端跑完 → 客户端同步补齐", async () => {
  const mock = await startMockUpstream(() => [
    { delta: { content: "前半" } },
    { delta: { content: "后半" }, finish: "stop", delayMs: 180 },
    { usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 }, delayMs: 30 },
  ]);
  const relay = await startRelayChild(mock.baseUrl);
  try {
    const plugin = loadPlugin();
    const user = aictUser("u-off", "离线测试");
    const env = makeClientEnv(relay.baseUrl, { id: "sess-off", title: "离线", messages: [user] });
    plugin.reg.hooks.onUserMessage({ ...env.ctx, sessionId: "sess-off", messageId: "u-off" });

    const controller = new AbortController();
    let aborted = false;
    try {
      await runHostTurn(
        plugin,
        env,
        "sess-off",
        [{ id: "u-off", role: "user", content: "离线测试" }],
        {
          signal: controller.signal,
          onFirstData: () => {
            aborted = true;
            controller.abort();
          },
        },
      );
    } catch (e) {
      if (!aborted) throw e;
    }
    assert.equal(aborted, true);

    // 模拟 AICT：断网后本地助手消息为部分内容 + error，并派发 onError 观察事件（宿主网络失败会触发）
    const sess = env.sessions.get("sess-off");
    sess.messages.push(aictAssistant("local-off", "前半", { error: "插件协议网络请求失败：aborted" }));
    env.sessions.set("sess-off", sess);
    plugin.reg.hooks.onError({ ...env.ctx, sessionId: "sess-off", stage: "model", message: "aborted" });

    await sleep(800);
    const out = plugin.reg.actions.sync_now.run(env.ctx);
    assert.match(out, /中转同步完成/);
    const updated = env.sessionUpdates[env.sessionUpdates.length - 1];
    assert.ok(updated, "应写回会话");
    const assistant = updated.messages[1];
    assert.equal(assistant.content, "前半后半");
    assert.equal(assistant.error, null);
    assert.equal(assistant.usage.inputTokens, 8);
    assert.equal(assistant.usage.outputTokens, 4);
    assert.equal(assistant.providerName, "m1");
  } finally {
    await relay.cleanup();
    await new Promise((resolve) => mock.server.close(resolve));
  }
});
