/* AICT 对话中转插件（客户端）
 * 运行时：AICT v6 JS 插件（Rhino，按 ES5 语法编写）
 *
 * 职责：
 * 1. 注册自定义协议 plugin:relay 与提供商预设，把 AICT 模型请求转发到中转服务器 /v1/turns；
 * 2. 轻量映射服务器 SSE 事件到 AICT 流式事件；
 * 3. 记录会话映射，支持通过动作/面板触发 POST /v1/sync/pull 并合并离线期间完成的助手消息。
 */
(function () {
  var PLUGIN_ID = "com.aict.chat.relay";
  var PROTOCOL_ID = "relay";
  var PROVIDER_PRESET_ID = "relay";
  var TITLE_MARKER = "会话标题生成器";
  var VERSION = "1.0.0";

  var STATE = {
    currentSessionId: "",
    lastPersistedSessionId: "",
    userMessageBySession: {},
    activeTurns: {},
    mapped: null,
    syncing: false,
    lastSyncAt: 0,
    lastSyncError: "",
    lastSyncSummary: null
  };

  // ---------------- 基础工具 ----------------

  function hasOwn(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
  }

  function pad2(n) {
    return n < 10 ? "0" + n : String(n);
  }

  function nowIso() {
    var d = new Date();
    return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) + " " +
      pad2(d.getHours()) + ":" + pad2(d.getMinutes()) + ":" + pad2(d.getSeconds());
  }

  function trimStr(v) {
    if (v === undefined || v === null) return "";
    return String(v).replace(/^\s+|\s+$/g, "");
  }

  function safeParseJson(text, fallback) {
    if (text === undefined || text === null || text === "") return fallback;
    if (typeof text === "object") return text;
    try {
      return JSON.parse(String(text));
    } catch (e) {
      return fallback;
    }
  }

  function safeStringify(v) {
    try {
      return JSON.stringify(v);
    } catch (e) {
      return "";
    }
  }

  function hashString(str) {
    var h = 2166136261;
    var s = String(str);
    for (var i = 0; i < s.length; i++) {
      h = h ^ s.charCodeAt(i);
      h = (h * 16777619) >>> 0;
    }
    return ("00000000" + h.toString(16)).slice(-8);
  }

  function makeLocalId(prefix) {
    return prefix + "_" + Date.now().toString(36) + "_" + Math.floor(Math.random() * 1000000000).toString(36);
  }

  function roleLower(m) {
    return trimStr(m && m.role).toLowerCase();
  }

  function storageGet(ctx, key, def) {
    try {
      var v = ctx.storage.get(key);
      if (v === undefined || v === null) return def;
      return v;
    } catch (e) {
      return def;
    }
  }

  function storageSet(ctx, key, value) {
    try {
      ctx.storage.set(key, String(value));
    } catch (e) {
      /* 存储失败不影响主流程 */
    }
  }

  function configBool(ctx, key, def) {
    var cfg = ctx && ctx.config ? ctx.config : {};
    var v = cfg[key];
    if (v === undefined || v === null || v === "") return def;
    if (typeof v === "boolean") return v;
    var s = String(v).toLowerCase();
    return s === "true" || s === "1" || s === "yes" || s === "on";
  }

  function configNumber(ctx, key, def) {
    var cfg = ctx && ctx.config ? ctx.config : {};
    var v = cfg[key];
    if (v === undefined || v === null || v === "") return def;
    var n = parseInt(String(v), 10);
    return isNaN(n) ? def : n;
  }

  function getDeviceId(ctx) {
    var id = storageGet(ctx, "relay.deviceId", "");
    if (!id) {
      id = makeLocalId("dev");
      storageSet(ctx, "relay.deviceId", id);
    }
    return id;
  }

  function getBaseUrl(ctx) {
    var raw = trimStr(ctx && ctx.provider ? ctx.provider.baseUrl : "");
    if (!raw) return "";
    return raw.replace(/\/+$/, "");
  }

  // ---------------- 提供商配置解析（同步/面板用） ----------------

  function findRelayProvider(ctx) {
    var list = [];
    try {
      list = ctx.providers.list() || [];
    } catch (e) {
      list = [];
    }
    var fallback = null;
    for (var i = 0; i < list.length; i++) {
      var p = list[i];
      if (!p) continue;
      if (p.pluginId === PLUGIN_ID && p.pluginProtocolId === PROTOCOL_ID) return p;
      if (p.pluginProtocolId === PROTOCOL_ID) {
        if (!fallback) fallback = p;
      }
    }
    return fallback;
  }

  function getRelayProviderConfig(ctx) {
    var p = findRelayProvider(ctx);
    if (!p) return { providerId: "", baseUrl: "", token: "" };
    var baseUrl = trimStr(p.baseUrl).replace(/\/+$/, "");
    var token = "";
    try {
      token = trimStr(ctx.providers.getApiKey(p.id));
    } catch (e) {
      token = "";
    }
    return { providerId: p.id, baseUrl: baseUrl, token: token, name: p.name || "AICT 中转" };
  }

  function extractErrorText(body) {
    var parsed = safeParseJson(body, null);
    if (parsed) {
      if (parsed.error) {
        if (typeof parsed.error === "string") return parsed.error;
        if (parsed.error.message) return String(parsed.error.message);
      }
      if (parsed.message) return String(parsed.message);
      if (parsed.detail) return String(parsed.detail);
    }
    var s = trimStr(body);
    return s ? s.slice(0, 300) : "";
  }

  // ---------------- 会话映射存储 ----------------

  function loadMappedSessions(ctx) {
    if (STATE.mapped) return STATE.mapped;
    var raw = storageGet(ctx, "relay.sessions", "");
    var parsed = safeParseJson(raw, {});
    if (!parsed || typeof parsed !== "object") parsed = {};
    STATE.mapped = parsed;
    return STATE.mapped;
  }

  function saveMappedSessions(ctx, map) {
    STATE.mapped = map;
    storageSet(ctx, "relay.sessions", safeStringify(map));
  }

  function rememberSession(ctx, sessionId) {
    if (!sessionId) return;
    var map = loadMappedSessions(ctx);
    if (!hasOwn(map, sessionId)) {
      map[sessionId] = { lastRevision: 0, addedAt: Date.now() };
      saveMappedSessions(ctx, map);
    }
  }

  // ---------------- 协议请求构建 ----------------

  function isTitleRequest(ctx) {
    var sp = String(ctx && ctx.systemPrompt ? ctx.systemPrompt : "");
    var hist = ctx && ctx.history && ctx.history.length ? ctx.history : [];
    return sp.indexOf(TITLE_MARKER) >= 0 && hist.length <= 1;
  }

  function findUserMessageIndex(history, id) {
    if (!id) return -1;
    for (var i = 0; i < history.length; i++) {
      if (roleLower(history[i]) === "user" && history[i].id && String(history[i].id) === String(id)) return i;
    }
    return -1;
  }

  function lastUserMessageIndex(history) {
    for (var i = history.length - 1; i >= 0; i--) {
      if (roleLower(history[i]) === "user") return i;
    }
    return -1;
  }

  function resolveSessionId(ctx, api) {
    var sid = STATE.currentSessionId || storageGet(api, "relay.lastSessionId", "");
    if (sid) return String(sid);
    try {
      var list = api.sessions.list() || [];
      if (list.length > 0 && list[0].id) return String(list[0].id);
    } catch (e) {
      /* ignore */
    }
    return "";
  }

  /**
   * 确定当前轮真实用户消息 id：
   * - 普通发送：onUserMessage 记录的就是最后一条 user；
   * - 草稿重试：history 末尾会出现合成的 assistant + user nudge（不在本地会话里），
   *   此时回退到本地会话快照中最后一条 USER 消息，保证 turnId 稳定。
   */
  function resolveTurnId(ctx, api, sessionId, history) {
    var mapped = sessionId
      ? (STATE.userMessageBySession[sessionId] || storageGet(api, "relay.turn." + sessionId, ""))
      : "";
    mapped = trimStr(mapped);
    var mappedIdx = mapped ? findUserMessageIndex(history, mapped) : -1;
    var laterUser = false;
    if (mappedIdx >= 0) {
      for (var j = mappedIdx + 1; j < history.length; j++) {
        if (roleLower(history[j]) === "user" && String(history[j].id) !== mapped) {
          laterUser = true;
          break;
        }
      }
    }
    if (mapped && mappedIdx >= 0 && !laterUser) return mapped;

    if (sessionId) {
      try {
        var sess = api.sessions.get(sessionId);
        var msgs = sess && sess.messages ? sess.messages : [];
        for (var i = msgs.length - 1; i >= 0; i--) {
          if (roleLower(msgs[i]) === "user" && msgs[i].id) {
            var cand = String(msgs[i].id);
            if (findUserMessageIndex(history, cand) >= 0) return cand;
            if (mapped && mappedIdx >= 0) return mapped;
            return cand;
          }
        }
      } catch (e) {
        /* ignore */
      }
    }
    if (mapped) return mapped;
    var idx = lastUserMessageIndex(history);
    if (idx >= 0 && history[idx].id) return String(history[idx].id);
    return "";
  }

  function computeRound(history, turnId) {
    var idx = findUserMessageIndex(history, turnId);
    if (idx < 0) idx = lastUserMessageIndex(history);
    if (idx < 0) return 1;
    var count = 0;
    for (var i = idx + 1; i < history.length; i++) {
      var m = history[i];
      if (roleLower(m) === "user") break;
      if (roleLower(m) === "assistant" && m.toolCalls && m.toolCalls.length > 0) count++;
    }
    return count + 1;
  }

  function buildPayloadMessages(history) {
    var out = [];
    for (var i = 0; i < history.length; i++) {
      var m = history[i];
      if (!m || typeof m !== "object") continue;
      var role = roleLower(m);
      if (role !== "user" && role !== "assistant") continue;
      var content = typeof m.content === "string" ? m.content : "";
      var atts = m.attachments && m.attachments.length ? m.attachments : [];
      if (atts.length > 0) {
        for (var a = 0; a < atts.length; a++) {
          var att = atts[a];
          if (!att) continue;
          var t = trimStr(att.type).toLowerCase();
          if (t !== "text") {
            throw new Error("中转插件 v1 暂不支持图片/PDF/音频/视频等二进制附件，请移除附件或切换到其它提供商");
          }
          if (typeof att.text === "string" && att.text.length > 0) {
            if (content.length > 0) content += "\n\n";
            content += "<file name=\"" + (att.name || "file.txt") + "\">\n" + att.text + "\n</file>";
          }
        }
      }
      var pm = { id: m.id ? String(m.id) : "", role: role, content: content };
      if (m.reasoning) pm.reasoning = String(m.reasoning);
      if (m.processText) pm.processText = String(m.processText);
      if (m.toolCalls && m.toolCalls.length > 0) {
        var calls = [];
        for (var c = 0; c < m.toolCalls.length; c++) {
          var tc = m.toolCalls[c] || {};
          calls.push({
            id: tc.id ? String(tc.id) : "",
            name: tc.name ? String(tc.name) : "",
            arguments: typeof tc.arguments === "string" ? tc.arguments : safeStringify(tc.arguments || {})
          });
        }
        pm.toolCalls = calls;
      }
      if (m.toolRuns && m.toolRuns.length > 0) {
        var runs = [];
        for (var r = 0; r < m.toolRuns.length; r++) {
          var tr = m.toolRuns[r] || {};
          var rt = typeof tr.resultText === "string" ? tr.resultText : (typeof tr.result === "string" ? tr.result : "");
          runs.push({
            id: tr.id ? String(tr.id) : ("call_" + r),
            name: tr.name ? String(tr.name) : "",
            arguments: typeof tr.arguments === "string" ? tr.arguments : "{}",
            status: tr.status ? String(tr.status) : "done",
            result: rt,
            error: tr.error === undefined ? null : tr.error
          });
        }
        pm.toolRuns = runs;
      }
      out.push(pm);
    }
    return out;
  }

  function buildToolsPayload(tools) {
    var out = [];
    if (!tools || !tools.length) return out;
    for (var i = 0; i < tools.length; i++) {
      var t = tools[i] || {};
      if (!t.name) continue;
      out.push({
        name: String(t.name),
        description: t.description ? String(t.description) : "",
        parameters: t.parameters && typeof t.parameters === "object" ? t.parameters : { type: "object", properties: {} }
      });
    }
    return out;
  }

  function makeHeaders(ctx, token) {
    var headers = {
      "Content-Type": "application/json",
      "Accept": "text/event-stream, application/json",
      "Authorization": "Bearer " + token
    };
    var deviceId = "";
    try {
      deviceId = getDeviceId(ctx);
    } catch (e) {
      deviceId = "";
    }
    if (deviceId) headers["X-Aict-Client"] = deviceId;
    return headers;
  }

  // ---------------- 协议事件映射 ----------------

  function normalizeServerUsage(raw) {
    if (!raw || typeof raw !== "object") return null;
    function num(a, b, c, d) {
      var keys = [a, b, c, d];
      for (var i = 0; i < keys.length; i++) {
        if (!keys[i]) continue;
        var v = raw[keys[i]];
        if (typeof v === "number" && isFinite(v)) return Math.max(0, Math.floor(v));
      }
      return 0;
    }
    var input = num("prompt_tokens", "input_tokens", "inputTokens", "promptTokens");
    var output = num("completion_tokens", "output_tokens", "outputTokens", "completionTokens");
    var total = num("total_tokens", "totalTokens", "totalTokens", "");
    var reasoning = num("reasoning_tokens", "reasoningTokens", "reasoningTokens", "");
    var cached = num("cached_tokens", "cachedTokens", "cache_read_input_tokens", "");
    return {
      prompt_tokens: input,
      completion_tokens: output,
      total_tokens: total || (input + output),
      reasoning_tokens: reasoning,
      cached_tokens: cached
    };
  }

  function mapServerEventToAictEvents(obj) {
    var type = trimStr(obj.type).toLowerCase();
    var events = [];
    if (type === "text" || type === "delta") {
      var delta = obj.delta !== undefined ? obj.delta : (obj.text !== undefined ? obj.text : obj.content);
      if (typeof delta === "string" && delta.length > 0) events.push({ type: "text", delta: delta });
      return events;
    }
    if (type === "reasoning" || type === "thinking") {
      var rd = obj.delta !== undefined ? obj.delta : obj.text;
      if (typeof rd === "string" && rd.length > 0) events.push({ type: "reasoning", delta: rd });
      return events;
    }
    if (type === "usage") {
      var u = normalizeServerUsage(obj.usage || obj);
      if (u) events.push({ type: "usage", usage: u });
      return events;
    }
    if (type === "toolcalls" || type === "tool_calls" || type === "toolcall" || type === "tool_call") {
      var callsRaw = obj.calls && obj.calls.length ? obj.calls : (obj.toolCalls && obj.toolCalls.length ? obj.toolCalls : (obj.name ? [obj] : []));
      var calls = [];
      for (var i = 0; i < callsRaw.length; i++) {
        var c = callsRaw[i] || {};
        var fn = c.function || {};
        var name = fn.name || c.name;
        if (!name) continue;
        var args = fn.arguments !== undefined ? fn.arguments : (c.arguments !== undefined ? c.arguments : c.input);
        if (args === undefined || args === null) args = "{}";
        if (typeof args !== "string") args = safeStringify(args);
        calls.push({
          id: c.id ? String(c.id) : makeLocalId("call"),
          name: String(name),
          arguments: args || "{}"
        });
      }
      if (calls.length > 0) events.push({ type: "toolCalls", calls: calls });
      return events;
    }
    if (type === "done" || type === "finish" || type === "finished") {
      var reason = obj.finishReason || obj.finish_reason || obj.reason || "stop";
      events.push({ type: "done", finishReason: String(reason) });
      return events;
    }
    if (type === "error" || type === "failure") {
      var msg = obj.message || obj.error || "中转服务器返回错误";
      events.push({ type: "error", message: String(msg) });
      return events;
    }
    return events;
  }

  function clearActiveIfDone(state) {
    if (!state || !state.conversationId) return;
    var active = STATE.activeTurns[state.conversationId];
    if (active && (!state.requestId || active.requestId === state.requestId)) {
      delete STATE.activeTurns[state.conversationId];
    }
  }

  function markActiveActivity(state) {
    if (!state || !state.conversationId) return;
    var active = STATE.activeTurns[state.conversationId];
    if (active && (!state.requestId || active.requestId === state.requestId)) {
      active.lastActivityAt = Date.now();
    }
  }

  /** 当前会话是否仍在本地流式生成（用于同步时跳过，避免与本地生成并发写会话）。 */
  function isSessionActive(sessionId) {
    var active = STATE.activeTurns && STATE.activeTurns[sessionId];
    if (!active) return false;
    var now = Date.now();
    var last = active.lastActivityAt || active.startedAt || 0;
    if (!last || now - last > 15000) {
      delete STATE.activeTurns[sessionId];
      return false;
    }
    return true;
  }

  // ---------------- 自定义协议 ----------------

  function buildRequest(ctx, api) {
    var baseUrl = getBaseUrl(ctx);
    if (!baseUrl) {
      throw new Error("请先在「提供商」页把 AICT 中转提供商的 Base URL 填为你的服务器地址（形如 https://host/v1）");
    }
    var token = trimStr(ctx.apiKey);
    if (!token) {
      throw new Error("请先在「提供商」页把中转 Token 填入该提供商的 API Key");
    }
    var deviceId = getDeviceId(api);
    var modelId = ctx.model && ctx.model.id ? String(ctx.model.id) : "auto";
    var params = ctx.model && ctx.model.params && typeof ctx.model.params === "object" ? ctx.model.params : {};
    var history = ctx.history && ctx.history.length ? ctx.history : [];
    var payloadMessages = buildPayloadMessages(history);

    if (isTitleRequest(ctx)) {
      var titlePayload = {
        version: 1,
        purpose: "title",
        clientId: deviceId,
        model: modelId,
        systemPrompt: String(ctx.systemPrompt || ""),
        params: params,
        tools: [],
        messages: payloadMessages,
        stream: true
      };
      return {
        url: baseUrl + "/turns",
        method: "POST",
        headers: makeHeaders(api, token),
        body: JSON.stringify(titlePayload),
        stream: true,
        state: { purpose: "title", requestId: "title_" + hashString(titlePayload.systemPrompt + "|" + safeStringify(payloadMessages)), lastSeq: 0, done: false }
      };
    }

    var sessionId = resolveSessionId(ctx, api);
    if (!sessionId) {
      throw new Error("无法确定当前会话 id，请确认已授予插件 sessions 权限并重新打开会话");
    }
    var turnId = resolveTurnId(ctx, api, sessionId, history);
    if (!turnId) {
      throw new Error("无法确定当前轮次的用户消息 id，请重试发送消息");
    }
    var round = computeRound(history, turnId);
    var toolsPayload = buildToolsPayload(ctx.tools);
    var bodyForHash = safeStringify({
      messages: payloadMessages,
      systemPrompt: String(ctx.systemPrompt || ""),
      tools: toolsPayload,
      round: round
    });
    var requestId = turnId + ":" + round + ":" + hashString(bodyForHash);

    rememberSession(api, sessionId);
    STATE.activeTurns[sessionId] = { requestId: requestId, startedAt: Date.now(), lastActivityAt: Date.now() };

    var payload = {
      version: 1,
      purpose: "chat",
      clientId: deviceId,
      conversationId: sessionId,
      turnId: turnId,
      requestId: requestId,
      round: round,
      model: modelId,
      systemPrompt: String(ctx.systemPrompt || ""),
      params: params,
      tools: toolsPayload,
      messages: payloadMessages,
      stream: true
    };

    return {
      url: baseUrl + "/turns",
      method: "POST",
      headers: makeHeaders(api, token),
      body: JSON.stringify(payload),
      stream: true,
      state: {
        purpose: "chat",
        conversationId: sessionId,
        turnId: turnId,
        requestId: requestId,
        round: round,
        lastSeq: 0,
        done: false
      }
    };
  }

  function onEvent(eventData, st, api) {
    var state = st && typeof st === "object" ? st : { lastSeq: 0, done: false };
    var obj = safeParseJson(eventData, null);
    if (!obj || typeof obj !== "object") {
      return { events: [], state: state };
    }
    if (typeof obj.seq === "number") {
      if (state.lastSeq && obj.seq <= state.lastSeq) {
        return { events: [], state: state };
      }
      state.lastSeq = obj.seq;
    }
    var events = mapServerEventToAictEvents(obj);
    markActiveActivity(state);
    for (var i = 0; i < events.length; i++) {
      if (events[i].type === "done" || events[i].type === "error") {
        state.done = true;
        clearActiveIfDone(state);
      }
    }
    return { events: events, state: state };
  }

  function onResponse(body, st, api) {
    var state = st && typeof st === "object" ? st : { lastSeq: 0, done: false };
    var events = [];
    var obj = safeParseJson(body, null);
    if (obj && obj.events && obj.events.length) {
      for (var i = 0; i < obj.events.length; i++) {
        var mapped = mapServerEventToAictEvents(obj.events[i] || {});
        for (var j = 0; j < mapped.length; j++) events.push(mapped[j]);
      }
    } else if (obj && typeof obj === "object" && obj.type) {
      events = mapServerEventToAictEvents(obj);
    } else if (obj && obj.choices && obj.choices.length) {
      var choice = obj.choices[0] || {};
      var msg = choice.message || choice.delta || {};
      if (typeof msg.content === "string" && msg.content) events.push({ type: "text", delta: msg.content });
      if (typeof msg.reasoning_content === "string" && msg.reasoning_content) events.push({ type: "reasoning", delta: msg.reasoning_content });
      if (!events.length && typeof body === "string" && body) events.push({ type: "text", delta: body });
    } else if (typeof body === "string" && body) {
      events.push({ type: "text", delta: body });
    }
    var hasEnd = false;
    for (var k = 0; k < events.length; k++) {
      if (events[k].type === "done" || events[k].type === "error") hasEnd = true;
    }
    if (!hasEnd) {
      events.push({ type: "done", finishReason: "stop" });
    }
    state.done = true;
    clearActiveIfDone(state);
    return { events: events, state: state };
  }

  // ---------------- 同步合并 ----------------

  function toNum(v) {
    var n = Number(v);
    return isFinite(n) && n > 0 ? Math.floor(n) : 0;
  }

  function mapUsageForAict(u) {
    if (!u || typeof u !== "object") return null;
    var input = toNum(u.inputTokens !== undefined ? u.inputTokens : (u.promptTokens !== undefined ? u.promptTokens : u.prompt_tokens));
    var output = toNum(u.outputTokens !== undefined ? u.outputTokens : (u.completionTokens !== undefined ? u.completionTokens : u.completion_tokens));
    var total = toNum(u.totalTokens !== undefined ? u.totalTokens : u.total_tokens);
    var reasoning = toNum(u.reasoningTokens !== undefined ? u.reasoningTokens : u.reasoning_tokens);
    var cached = toNum(u.cachedTokens !== undefined ? u.cachedTokens : (u.cached_tokens !== undefined ? u.cached_tokens : u.cache_read_input_tokens));
    if (!input && !output && !total && !reasoning && !cached) return null;
    return {
      inputTokens: input,
      outputTokens: output,
      totalTokens: total || (input + output),
      reasoningTokens: reasoning,
      cachedTokens: cached
    };
  }

  function mapToolCallsForAict(raw) {
    var out = [];
    if (!raw || !raw.length) return out;
    for (var i = 0; i < raw.length; i++) {
      var c = raw[i] || {};
      if (!c.name) continue;
      out.push({
        id: c.id ? String(c.id) : ("call_" + i),
        name: String(c.name),
        arguments: typeof c.arguments === "string" ? c.arguments : safeStringify(c.arguments || {})
      });
    }
    return out;
  }

  function mapToolRunsForAict(raw, localRuns) {
    var out = [];
    if (!raw || !raw.length) return out;
    for (var i = 0; i < raw.length; i++) {
      var r = raw[i] || {};
      var id = r.id ? String(r.id) : ("call_" + i);
      var resultText = typeof r.resultText === "string" ? r.resultText : (typeof r.result === "string" ? r.result : "");
      var run = {
        id: id,
        name: r.name ? String(r.name) : "",
        arguments: typeof r.arguments === "string" ? r.arguments : "{}",
        status: r.status ? String(r.status) : "done",
        resultText: resultText,
        error: r.error === undefined ? null : r.error
      };
      if (localRuns && localRuns.length) {
        for (var l = 0; l < localRuns.length; l++) {
          var lr = localRuns[l];
          if (lr && String(lr.id) === id) {
            var keep = ["search", "asset", "viewingAssetId", "imagePng"];
            for (var k = 0; k < keep.length; k++) {
              if (lr[keep[k]] !== undefined && lr[keep[k]] !== null) run[keep[k]] = lr[keep[k]];
            }
            break;
          }
        }
      }
      out.push(run);
    }
    return out;
  }

  function mapAssistantForAict(sa, fallbackProviderName) {
    var now = Date.now();
    return {
      id: sa && sa.id ? String(sa.id) : makeLocalId("srv_msg"),
      role: "ASSISTANT",
      content: sa && typeof sa.content === "string" ? sa.content : "",
      reasoning: sa && typeof sa.reasoning === "string" ? sa.reasoning : "",
      processText: sa && typeof sa.processText === "string" ? sa.processText : "",
      attachments: [],
      createdAt: sa && typeof sa.createdAt === "number" ? sa.createdAt : now,
      modelId: sa && sa.model ? String(sa.model) : "",
      providerName: sa && sa.providerName ? String(sa.providerName) : (fallbackProviderName || "AICT 中转"),
      usage: sa ? mapUsageForAict(sa.usage) : null,
      error: sa && sa.error ? String(sa.error) : null,
      stopped: false,
      webSearchRequested: false,
      search: null,
      toolCalls: sa ? mapToolCallsForAict(sa.toolCalls) : [],
      toolRuns: sa ? mapToolRunsForAict(sa.toolRuns, null) : [],
      turnDurationMs: 0
    };
  }

  function mapUserForAict(um) {
    return {
      id: um && um.id ? String(um.id) : makeLocalId("usr"),
      role: "USER",
      content: um && typeof um.content === "string" ? um.content : "",
      reasoning: "",
      processText: "",
      attachments: [],
      createdAt: um && typeof um.createdAt === "number" ? um.createdAt : Date.now(),
      modelId: "",
      providerName: "",
      usage: null,
      error: null,
      stopped: false,
      webSearchRequested: false,
      search: null,
      toolCalls: [],
      toolRuns: [],
      turnDurationMs: 0
    };
  }

  function messagesEquivalentForSync(existing, next) {
    return existing.content === next.content &&
      existing.reasoning === next.reasoning &&
      existing.processText === next.processText &&
      (existing.error === undefined ? null : existing.error) === (next.error === undefined ? null : next.error) &&
      !!existing.stopped === !!next.stopped &&
      safeStringify(existing.toolCalls || []) === safeStringify(next.toolCalls || []) &&
      safeStringify(existing.toolRuns || []) === safeStringify(next.toolRuns || []) &&
      safeStringify(existing.usage || null) === safeStringify(next.usage || null) &&
      String(existing.modelId || "") === String(next.modelId || "") &&
      String(existing.providerName || "") === String(next.providerName || "");
  }

  function mergeAssistantIntoLocal(existing, sa, turnStatus, turnError, fallbackProviderName) {
    var mapped = mapAssistantForAict(sa, fallbackProviderName);
    var status = trimStr(turnStatus).toLowerCase();
    if (status === "completed") {
      var next = {
        content: mapped.content.length > 0 || !existing.content ? mapped.content : existing.content,
        reasoning: mapped.reasoning,
        processText: mapped.processText,
        error: null,
        stopped: false,
        toolCalls: mapped.toolCalls,
        toolRuns: mapToolRunsForAict(sa.toolRuns, existing.toolRuns),
        usage: mapped.usage || existing.usage || null,
        modelId: mapped.modelId || existing.modelId || "",
        providerName: mapped.providerName || existing.providerName || fallbackProviderName || "AICT 中转"
      };
      var changed = !messagesEquivalentForSync(existing, next);
      if (!changed) return { changed: false };
      existing.content = next.content;
      existing.reasoning = next.reasoning;
      existing.processText = next.processText;
      existing.error = null;
      existing.stopped = false;
      existing.toolCalls = next.toolCalls;
      existing.toolRuns = next.toolRuns;
      existing.usage = next.usage;
      existing.modelId = next.modelId;
      existing.providerName = next.providerName;
      return { changed: true };
    }

    // failed / interrupted / awaiting_client：只补缺，不覆盖本地更完整的结果
    var canFill = !existing.content || existing.error || existing.stopped;
    if (!canFill) return { changed: false };
    var serverContent = mapped.content || "";
    if (existing.content && existing.content.length > serverContent.length && !existing.error) {
      return { changed: false };
    }
    var errText = turnError || mapped.error ||
      (status === "awaiting_client" ? "该轮工具调用尚未完成（客户端离线或已中断）" : "该轮未完成");
    existing.content = serverContent || existing.content || "";
    if (mapped.reasoning) existing.reasoning = mapped.reasoning;
    if (mapped.processText) existing.processText = mapped.processText;
    if (mapped.toolCalls.length > 0 || !existing.toolCalls) existing.toolCalls = mapped.toolCalls;
    if (mapped.toolRuns.length > 0) existing.toolRuns = mapToolRunsForAict(sa.toolRuns, existing.toolRuns);
    if (mapped.usage) existing.usage = mapped.usage;
    if (mapped.modelId) existing.modelId = mapped.modelId;
    if (mapped.providerName) existing.providerName = mapped.providerName;
    existing.error = errText;
    existing.stopped = false;
    return { changed: true };
  }

  function mergeTurnIntoMessages(messages, turn) {
    var status = trimStr(turn && turn.status).toLowerCase();
    var userMsgId = String(turn && (turn.userMessageId || (turn.userMessage && turn.userMessage.id) || turn.turnId) || "");
    var serverAssistants = turn && turn.assistantMessages && turn.assistantMessages.length ? turn.assistantMessages : [];
    var fallbackProviderName = (turn && turn.providerName) ? String(turn.providerName) : "AICT 中转";
    var ui = -1;
    if (userMsgId) {
      for (var i = 0; i < messages.length; i++) {
        if (messages[i] && String(messages[i].id) === userMsgId) {
          ui = i;
          break;
        }
      }
    }

    var inserted = 0;
    if (ui < 0) {
      // 本地找不到该用户消息：仅当会话为空或轮次时间更新时追加，避免破坏编辑/分支后的本地结构
      var last = messages.length > 0 ? messages[messages.length - 1] : null;
      var turnTime = turn && typeof turn.updatedAt === "number" ? turn.updatedAt : 0;
      var lastTime = last && typeof last.createdAt === "number" ? last.createdAt : 0;
      var canAppend = messages.length === 0 || turnTime >= lastTime;
      if (!canAppend) return { changed: false, inserted: 0 };
      var appended = [];
      if (turn && turn.userMessage) {
        var userObj = mapUserForAict(turn.userMessage);
        if (userMsgId) userObj.id = userMsgId;
        messages.push(userObj);
        inserted++;
        ui = messages.length - 1;
        for (var a0 = 0; a0 < serverAssistants.length; a0++) {
          messages.push(mapAssistantForAict(serverAssistants[a0], fallbackProviderName));
          inserted++;
        }
        return { changed: true, inserted: inserted };
      }
      return { changed: false, inserted: 0 };
    }

    // 找到用户消息后连续的助手消息组
    var groupEnd = ui + 1;
    while (groupEnd < messages.length && roleLower(messages[groupEnd]) === "assistant") groupEnd++;
    var group = messages.slice(ui + 1, groupEnd);
    var changed = false;
    var maxLen = Math.max(group.length, serverAssistants.length);
    for (var k = 0; k < maxLen; k++) {
      var sa = serverAssistants[k];
      if (!sa) continue;
      if (k < group.length) {
        var res = mergeAssistantIntoLocal(group[k], sa, status, turn && turn.error, fallbackProviderName);
        if (res.changed) changed = true;
      } else {
        var fresh = mapAssistantForAict(sa, fallbackProviderName);
        if (status !== "completed") {
          var st = trimStr(status).toLowerCase();
          fresh.error = (turn && turn.error) || fresh.error ||
            (st === "awaiting_client" ? "该轮工具调用尚未完成（客户端离线或已中断）" : "该轮未完成");
        }
        group.push(fresh);
        inserted++;
        changed = true;
      }
    }
    if (changed) {
      var args = [ui + 1, groupEnd - ui - 1];
      var m;
      for (m = 0; m < group.length; m++) args.push(group[m]);
      Array.prototype.splice.apply(messages, args);
    }
    return { changed: changed, inserted: inserted };
  }

  function buildMessagesFromTurns(turns) {
    var messages = [];
    for (var i = 0; i < turns.length; i++) {
      var t = turns[i] || {};
      var um = t.userMessage || { id: t.userMessageId || t.turnId, role: "user", content: "" };
      var u = mapUserForAict(um);
      if (t.userMessageId) u.id = String(t.userMessageId);
      messages.push(u);
      var assistants = t.assistantMessages && t.assistantMessages.length ? t.assistantMessages : [];
      for (var k = 0; k < assistants.length; k++) {
        var a = mapAssistantForAict(assistants[k], t.providerName);
        if (trimStr(t.status).toLowerCase() !== "completed") {
          var st = trimStr(t.status).toLowerCase();
          a.error = t.error || a.error || (st === "awaiting_client" ? "该轮工具调用尚未完成" : "该轮未完成");
        }
        messages.push(a);
      }
    }
    return { messages: messages };
  }

  function applySyncConversation(ctx, convRes, mapped) {
    var sid = String(convRes.id);
    var turns = convRes.turns && convRes.turns.length ? convRes.turns : [];
    var newRevision = typeof convRes.revision === "number" ? convRes.revision : (mapped[sid] ? mapped[sid].lastRevision || 0 : 0);
    var session = null;
    try {
      session = ctx.sessions.get(sid);
    } catch (e) {
      session = null;
    }

    if (!session) {
      if (!configBool(ctx, "restoreMissingSessions", false) || turns.length === 0) {
        if (mapped[sid]) mapped[sid].lastRevision = newRevision;
        else mapped[sid] = { lastRevision: newRevision, addedAt: Date.now() };
        return { updated: false, updatedTurns: 0, insertedMessages: 0 };
      }
      var rebuilt = buildMessagesFromTurns(turns);
      try {
        ctx.sessions.create({
          id: sid,
          title: "中转会话",
          messages: rebuilt.messages,
          createdAt: Date.now(),
          updatedAt: Date.now()
        });
      } catch (e) {
        return { updated: false, updatedTurns: 0, insertedMessages: 0, error: String(e && e.message ? e.message : e) };
      }
      if (mapped[sid]) mapped[sid].lastRevision = newRevision;
      else mapped[sid] = { lastRevision: newRevision, addedAt: Date.now() };
      return { updated: true, updatedTurns: turns.length, insertedMessages: rebuilt.messages.length };
    }

    if (turns.length === 0) {
      if (mapped[sid]) mapped[sid].lastRevision = newRevision;
      else mapped[sid] = { lastRevision: newRevision, addedAt: Date.now() };
      return { updated: false, updatedTurns: 0, insertedMessages: 0 };
    }

    var messages = session.messages && session.messages.length ? session.messages.slice() : [];
    var updatedTurns = 0;
    var inserted = 0;
    for (var i = 0; i < turns.length; i++) {
      var r = mergeTurnIntoMessages(messages, turns[i]);
      if (r.changed) updatedTurns++;
      inserted += r.inserted || 0;
    }
    if (updatedTurns > 0 || inserted > 0) {
      try {
        ctx.sessions.update({ id: sid, messages: messages });
      } catch (e) {
        return {
          updated: false,
          updatedTurns: 0,
          insertedMessages: 0,
          error: String(e && e.message ? e.message : e)
        };
      }
    }
    if (mapped[sid]) mapped[sid].lastRevision = newRevision;
    else mapped[sid] = { lastRevision: newRevision, addedAt: Date.now() };
    return { updated: updatedTurns > 0 || inserted > 0, updatedTurns: updatedTurns, insertedMessages: inserted };
  }

  function syncNow(ctx, opts) {
    opts = opts || {};
    if (STATE.syncing) {
      return { busy: true, syncedSessions: 0, updatedTurns: 0, insertedMessages: 0, skipped: 0 };
    }
    STATE.syncing = true;
    try {
      var cfg = getRelayProviderConfig(ctx);
      if (!cfg.baseUrl) {
        throw new Error("未找到 AICT 中转提供商配置，请先在「提供商」页配置 Base URL 与 API Key");
      }
      if (!cfg.token) {
        throw new Error("未配置中转 Token：请在「提供商」页把中转 Token 填入该提供商的 API Key");
      }
      var mapped = loadMappedSessions(ctx);
      var ids = [];
      for (var id in mapped) {
        if (hasOwn(mapped, id)) ids.push(id);
      }
      ids.sort(function (a, b) {
        var ta = mapped[a] && mapped[a].addedAt ? mapped[a].addedAt : 0;
        var tb = mapped[b] && mapped[b].addedAt ? mapped[b].addedAt : 0;
        return tb - ta;
      });
      var maxConv = opts.maxConversations || configNumber(ctx, "maxSyncConversations", 30);
      if (maxConv <= 0) maxConv = 30;
      var selected = [];
      var skipped = 0;
      for (var i = 0; i < ids.length && selected.length < maxConv; i++) {
        var sid = ids[i];
        if (isSessionActive(sid)) {
          skipped++;
          continue;
        }
        var rev = mapped[sid] && mapped[sid].lastRevision ? mapped[sid].lastRevision : 0;
        selected.push({ id: sid, sinceRevision: rev });
      }
      if (selected.length === 0) {
        var emptySummary = { syncedSessions: 0, updatedTurns: 0, insertedMessages: 0, skipped: skipped, results: [] };
        STATE.lastSyncSummary = emptySummary;
        return emptySummary;
      }
      var deviceId = getDeviceId(ctx);
      var res = ctx.http({
        url: cfg.baseUrl + "/sync/pull",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept": "application/json",
          "Authorization": "Bearer " + cfg.token,
          "X-Aict-Client": deviceId
        },
        body: JSON.stringify({ deviceId: deviceId, conversations: selected, limit: opts.limit || 100 }),
        timeoutMs: opts.timeoutMs || 15000
      });
      if (!res || res.ok !== true) {
        throw new Error(res && res.error ? res.error : "同步请求失败（网络错误或超时）");
      }
      if (res.status !== 200) {
        var detail = extractErrorText(res.body);
        throw new Error("同步失败：HTTP " + res.status + (detail ? " · " + detail : ""));
      }
      var data = safeParseJson(res.body, null);
      if (!data || !data.conversations) {
        throw new Error("同步响应格式错误");
      }
      var summary = { syncedSessions: 0, updatedTurns: 0, insertedMessages: 0, skipped: skipped, results: [] };
      var failedConversations = [];
      for (var c = 0; c < data.conversations.length; c++) {
        var convRes = data.conversations[c];
        if (!convRes || !convRes.id) continue;
        var result = applySyncConversation(ctx, convRes, mapped);
        saveMappedSessions(ctx, mapped);
        if (result.error) {
          failedConversations.push({ id: String(convRes.id), error: result.error });
          continue;
        }
        if (result.updated) {
          summary.syncedSessions++;
          summary.updatedTurns += result.updatedTurns;
          summary.insertedMessages += result.insertedMessages;
        }
        summary.results.push({ id: String(convRes.id), revision: convRes.revision, changed: !!result.updated });
      }
      if (failedConversations.length > 0) {
        summary.errors = failedConversations;
      }
      STATE.lastSyncAt = Date.now();
      storageSet(ctx, "relay.lastSyncAt", String(STATE.lastSyncAt));
      STATE.lastSyncError = failedConversations.length > 0 ? ("部分会话合并失败：" + failedConversations.length + " 个") : "";
      storageSet(ctx, "relay.lastSyncError", STATE.lastSyncError);
      STATE.lastSyncSummary = summary;
      return summary;
    } catch (e) {
      STATE.lastSyncError = e && e.message ? e.message : String(e);
      storageSet(ctx, "relay.lastSyncError", STATE.lastSyncError);
      throw e;
    } finally {
      STATE.syncing = false;
    }
  }

  // ---------------- 面板 / 动作辅助 ----------------

  function getStatusInfo(ctx) {
    var cfg = getRelayProviderConfig(ctx);
    var mapped = loadMappedSessions(ctx);
    var mappedIds = [];
    for (var id in mapped) {
      if (hasOwn(mapped, id)) mappedIds.push(id);
    }
    var lastSyncAt = STATE.lastSyncAt || parseInt(storageGet(ctx, "relay.lastSyncAt", "0"), 10) || 0;
    var lastSyncError = STATE.lastSyncError || storageGet(ctx, "relay.lastSyncError", "");
    return {
      version: VERSION,
      configured: !!(cfg.baseUrl && cfg.token),
      providerId: cfg.providerId,
      providerName: cfg.name || "",
      baseUrl: cfg.baseUrl,
      tokenPresent: !!cfg.token,
      deviceId: getDeviceId(ctx),
      mappedSessions: mappedIds.length,
      mappedSessionIds: mappedIds,
      currentSessionId: STATE.currentSessionId || "",
      activeTurnCount: countKeys(STATE.activeTurns),
      syncing: !!STATE.syncing,
      lastSyncAt: lastSyncAt,
      lastSyncAtText: lastSyncAt ? new Date(lastSyncAt).toLocaleString() : "",
      lastSyncError: lastSyncError,
      lastSyncSummary: STATE.lastSyncSummary
    };
  }

  function countKeys(obj) {
    var n = 0;
    for (var k in obj) {
      if (hasOwn(obj, k)) n++;
    }
    return n;
  }

  function panelHttpGet(ctx, url, token) {
    var headers = { "Accept": "application/json" };
    if (token) headers["Authorization"] = "Bearer " + token;
    return ctx.http({ url: url, method: "GET", headers: headers, timeoutMs: 5000 });
  }

  function listModels(ctx) {
    var cfg = getRelayProviderConfig(ctx);
    if (!cfg.baseUrl) throw new Error("未配置中转服务器 Base URL");
    if (!cfg.token) throw new Error("未配置中转 Token");
    var res = panelHttpGet(ctx, cfg.baseUrl + "/models", cfg.token);
    if (!res || res.ok !== true) throw new Error(res && res.error ? res.error : "请求失败");
    if (res.status !== 200) throw new Error("HTTP " + res.status + (extractErrorText(res.body) ? " · " + extractErrorText(res.body) : ""));
    var data = safeParseJson(res.body, null);
    var ids = [];
    if (data && data.data && data.data.length) {
      for (var i = 0; i < data.data.length; i++) {
        if (data.data[i] && data.data[i].id) ids.push(String(data.data[i].id));
      }
    }
    return { ok: true, models: ids, baseUrl: cfg.baseUrl };
  }

  function testConnection(ctx) {
    var cfg = getRelayProviderConfig(ctx);
    if (!cfg.baseUrl) return { ok: false, error: "未配置中转服务器 Base URL" };
    if (!cfg.token) return { ok: false, error: "未配置中转 Token（提供商 API Key）" };
    var out = { ok: false, baseUrl: cfg.baseUrl, healthOk: false, authOk: false, models: [] };
    try {
      var h = panelHttpGet(ctx, cfg.baseUrl + "/health", "");
      if (h && h.ok === true && h.status === 200) {
        out.healthOk = true;
        out.health = safeParseJson(h.body, null);
      }
    } catch (e) {
      /* ignore */
    }
    try {
      var m = listModels(ctx);
      out.authOk = true;
      out.ok = true;
      out.models = m.models;
    } catch (e2) {
      out.error = e2 && e2.message ? e2.message : String(e2);
      if (out.healthOk) out.error = "服务器可达，但鉴权或模型列表失败：" + out.error;
    }
    return out;
  }

  // ---------------- 注册 ---------------

  AICT.registerProtocol({
    id: PROTOCOL_ID,
    name: "AICT 中转协议",
    description: "通过自建中转服务器转发模型请求，服务端维护会话与流式，支持离线同步",
    buildRequest: buildRequest,
    onEvent: onEvent,
    onResponse: onResponse
  });

  AICT.registerProvider({
    id: PROVIDER_PRESET_ID,
    name: "AICT 中转",
    protocol: "plugin:" + PROTOCOL_ID,
    baseUrl: "http://127.0.0.1:8787/v1",
    models: [
      { id: "auto", name: "自动（服务器默认模型）", vision: false, pdf: false, reasoning: true }
    ]
  });

  AICT.registerHook("beforeRequest", function (ctx) {
    if (ctx && ctx.sessionId) {
      var sid = String(ctx.sessionId);
      STATE.currentSessionId = sid;
      if (STATE.lastPersistedSessionId !== sid) {
        STATE.lastPersistedSessionId = sid;
        storageSet(ctx, "relay.lastSessionId", sid);
      }
    }
    return null;
  });

  AICT.registerHook("onUserMessage", function (ctx) {
    if (ctx && ctx.sessionId && ctx.messageId) {
      var sid = String(ctx.sessionId);
      var mid = String(ctx.messageId);
      STATE.currentSessionId = sid;
      STATE.userMessageBySession[sid] = mid;
      storageSet(ctx, "relay.turn." + sid, mid);
    }
    return null;
  });

  AICT.registerHook("onReply", function (ctx) {
    if (!configBool(ctx, "autoSyncOnReply", true)) return null;
    try {
      syncNow(ctx, { timeoutMs: 4000, maxConversations: 5 });
    } catch (e) {
      try {
        if (ctx && ctx.log) ctx.log("onReply 自动同步失败：" + (e && e.message ? e.message : String(e)));
      } catch (e2) {
        /* ignore */
      }
    }
    return null;
  });

  AICT.registerHook("onError", function (ctx) {
    if (ctx && ctx.sessionId) {
      var sid = String(ctx.sessionId);
      var active = STATE.activeTurns ? STATE.activeTurns[sid] : null;
      if (active && (!ctx.stage || ctx.stage === "model" || ctx.stage === "protocol" || ctx.stage === "generation")) {
        delete STATE.activeTurns[sid];
      }
    }
    return null;
  });

  AICT.registerHook("onSessionDelete", function (ctx) {
    if (ctx && ctx.sessionId) {
      var sid = String(ctx.sessionId);
      delete STATE.userMessageBySession[sid];
      if (STATE.activeTurns) delete STATE.activeTurns[sid];
      if (STATE.currentSessionId === sid) STATE.currentSessionId = "";
      try {
        ctx.storage.remove("relay.turn." + sid);
      } catch (e) {
        /* ignore */
      }
      var map = loadMappedSessions(ctx);
      if (hasOwn(map, sid)) {
        delete map[sid];
        saveMappedSessions(ctx, map);
      }
    }
    return null;
  });

  AICT.registerAction({
    id: "sync_now",
    title: "同步中转消息",
    description: "从 AICT 中转服务器拉取已完成但本地缺失/未完成的助手消息",
    placement: "chat",
    run: function (ctx) {
      try {
        var r = syncNow(ctx, {});
        if (r && r.busy) return "中转同步正在进行中";
        var msg = "中转同步完成：更新 " + (r.updatedTurns || 0) + " 轮，新增 " + (r.insertedMessages || 0) + " 条消息";
        if (r.errors && r.errors.length) msg += "（" + r.errors.length + " 个会话失败）";
        try {
          if (ctx && ctx.notify) ctx.notify(msg);
        } catch (e) {
          /* ignore */
        }
        return msg;
      } catch (e) {
        var err = "中转同步失败：" + (e && e.message ? e.message : String(e));
        try {
          if (ctx && ctx.notify) ctx.notify(err);
        } catch (e2) {
          /* ignore */
        }
        return err;
      }
    }
  });

  AICT.registerPanelHandler("relay", function (action, data, ctx) {
    var act = String(action || "");
    if (act === "status") return getStatusInfo(ctx);
    if (act === "test_connection") return testConnection(ctx);
    if (act === "list_models") {
      try {
        return listModels(ctx);
      } catch (e) {
        return { ok: false, error: e && e.message ? e.message : String(e) };
      }
    }
    if (act === "sync_now") {
      try {
        var r = syncNow(ctx, {});
        return { ok: true, summary: r, status: getStatusInfo(ctx) };
      } catch (e) {
        return { ok: false, error: e && e.message ? e.message : String(e), status: getStatusInfo(ctx) };
      }
    }
    if (act === "refresh_status") return getStatusInfo(ctx);
    return { error: "unknown action: " + act };
  });
})();
