# AICT 对话中转插件规划（客户端 + 服务器端）

> 状态：**阶段 1–2 已实现，阶段 0–3 部分实现**（Anthropic / OpenAI Responses 适配已含；二进制附件与服务端上下文预算留待后续）
> 参照仓库：[AICT](https://github.com/Zhengruize/AICT)（v6.0.0）的 `docs/PLUGINS.md`、`docs/PLUGIN_COMMUNICATION_PLAN.md`、`docs/TECHNICAL.md` 及宿主源码
> 目标仓库：`AICT-Chat-Server-Plugin`
> 实现说明见 [README.md](../README.md) 与 [PROTOCOL.md](PROTOCOL.md)

## 1. 目标与范围

### 1.1 是什么

做一套“对话中转”方案，分两端：

- **客户端**：一个 AICT JS 插件（zip 包），作为 AICT 与中转服务器之间的适配层。
- **服务器端**：一个独立部署的中转服务，持有真正的上游 API Key，负责把对话请求转发到真正的模型 API，维护会话/轮次状态、流式事件日志，并支持客户端离线后的补齐同步。

核心流程：

```text
AICT App（原生聊天界面 / 上下文管理 / 本地会话）
   │  自定义协议：buildRequest / onEvent
   ▼
客户端插件（com.aict.chat.relay）
   │  POST {baseUrl}/turns  (SSE)
   ▼
中转服务器（Node.js + SQLite）
   │  后台生成任务 + 事件日志 + 会话/轮次持久化
   ▼
真正的上游 API（OpenAI Chat / OpenAI Responses / Anthropic）
```

关键点：**上游生成与客户端连接解耦**。客户端断网、切后台、杀进程甚至点“停止”后，服务器仍把当前轮次跑完并落库；客户端恢复后通过同步接口把缺失的助手消息合并回 AICT 本地会话。

### 1.2 明确不做（v1 边界）

- 不改 AICT 宿主代码：只交付“AICT 插件 zip + 独立服务器”，依赖 v6.0.0 已有扩展点。
- 不做后台常驻同步：AICT JS 插件没有后台线程/生命周期钩子，离线同步由用户触发（聊天栏动作 / 面板按钮），或在下一次在线答复后尽力补同步。
- 不做多租户账号体系、计费、配额后台；v1 用静态 Token → owner 映射。
- 不做跨设备实时推送/WebSocket 广播；以同步拉取为主。
- 不做端到端加密：服务器可见明文对话与上游 Key，定位为自托管个人/小团队中转，需 HTTPS 与访问控制。
- v1 不做二进制附件（图片/PDF/音频/视频）中转；文本附件内联传递；工具在客户端本地执行，服务器只做协议适配与持久化。
- 不保证“离线期间正在进行的工具调用循环”自动续跑（原因见 §7.5）。

---

## 2. 对 AICT 宿主能力的调研结论（方案依据）

以下结论来自 AICT v6.0.0 文档与源码，直接决定两端设计：

| # | 事实（宿主行为） | 对方案的影响 |
|---|---|---|
| 1 | JS 插件可 `AICT.registerProtocol` 注册自定义协议，可 `AICT.registerProvider` 注册预设，`protocol: "plugin:<协议id>"` 时宿主把请求交给插件适配器（见 `PluginManager.kt` 中 provider 构建逻辑） | 客户端主链路采用“插件提供商 + 自定义协议”，保留 AICT 原生聊天、流式、工具与上下文管理 |
| 2 | 自定义协议回调：`buildRequest(ctx, api)` 返回 `{url, method, headers, body, stream, state}`；`onEvent(event, state, api)` 逐条处理 SSE `data:`；`onResponse(body, state, api)` 处理非流式。SSE 中 `:`、`event:`、`id:`、`retry:` 行被忽略 | 服务器直接输出 AICT 兼容的 SSE 事件即可，客户端插件做薄映射 |
| 3 | `buildRequest` 的 `ctx` 只有 `provider/model/apiKey/systemPrompt/history/tools`，**没有 `sessionId`**；但 `history` 每项带 `id`，且 `beforeRequest` 钩子的 `ctx` 带 `sessionId` | 用 `beforeRequest` 同步记录当前 `sessionId`（顶层变量 + storage 兜底），`buildRequest` 注入 `conversationId`；`turnId` 取 history 中最后一条 user 消息 id |
| 4 | `beforeRequest` 在每轮提问开始、上下文规划前同步调用一次；工具多轮循环复用同一 `sessionId` | 一次用户提问内多个工具轮次可按 `历史结构` 计算 round，生成稳定 `requestId = turnId:round` |
| 5 | 标题生成会走当前提供商的自定义协议，`systemPrompt` 以“你是会话标题生成器”开头，history 只有一条 user 消息且没有 `beforeRequest` 钩子 | 必须识别 `purpose: "title"` 并让服务器**不落库**，否则会污染会话与轮次 |
| 6 | 自动上下文摘要调用 `ApiClient.streamChat(ChatRequest(...))` 时**没有传 `customProtocol`**，会按 `provider.protocol`（插件协议提供商固定回落 `OPENAI_CHAT`）直接请求 `${baseUrl}/chat/completions`；拉取模型列表请求 `${baseUrl}/models` | 服务器除自定义中转接口外，还必须实现 OpenAI 兼容的 `POST /v1/chat/completions`（无状态转发）和 `GET /v1/models` |
| 7 | 自定义协议的 `history` 是 AICT 上下文预算/摘要/裁剪后的结果；附件只有 `path`/`name`/`mime`/`text`，无二进制内容 | 服务器以自身规范历史为准，合并客户端 history；v1 对非 TEXT 附件直接报错；服务器需记录被客户端裁剪/离线缺失的助手回复 |
| 8 | 插件运行时是**单插件单线程串行**：同一插件的 hook、协议 `onEvent`、面板、动作共用一个独占线程；协议超时 45s、工具/面板 25s、钩子 15s | `onEvent` 必须极轻；禁止在钩子/`onEvent` 中做长网络请求，否则阻塞流式；同步网络请求只在面板/动作中做，并限时分片 |
| 9 | `ctx.http` 是同步请求，`timeoutMs` 上限 25000ms；自定义协议主请求由宿主 OkHttp 发起（连接 30s / 读 300s） | 同步拉取需批量、分页、限时；服务器 SSE 每 10–15s 发 `: ping` 保活 |
| 10 | 客户端配置提供商时，Base URL / API Key / 模型列表均可编辑；API Key 走 AICT Keystore 加密；插件同步侧可通过 `providers.list` + `providers.getApiKey` 读取 | 中转地址与令牌只配置一处：AICT 提供商页中的插件提供商。API Key 填中转 Token；服务器保存真正的上游 Key |
| 11 | 插件 `networkDomains` 是清单静态字段；需要允许用户自定义服务器地址则需 `["*"]` | 清单声明 `network` + `networkDomains: ["*"]`，文档提示收紧方式与风险 |
| 12 | 缓存/同步写回通过宿主 API：`sessions.get / list / create / update`；`sessions.update` 会合并部分字段，若更新的是当前会话会刷新 UI 状态 | 同步引擎用 `sessions.get` + 仅更新 `messages` 写回；可实时刷新当前会话 |
| 13 | 生成失败/客户端断网会使 AICT 助手消息带 `error` 或 `stopped`，保留部分内容；`onReply` 在 v6.0.0 源码中仅 `reply` 工具路径派发，普通文本答复不派发 | 不能只依赖 `onReply`；服务器以自身完成的最终消息为准；同步时按 turn 纠正/补齐本地助手消息，清掉 `error/stopped` |
| 14 | AICT 的 `draft → reply` 工作流中最终答复正文来自 `reply` 工具参数，而不是普通流式文本；本地助手消息还会带 `processText/toolCalls/toolRuns` | 服务器识别 `reply` 工具调用并提取 `content` 作为最终答复；同步时回填 `content/reasoning/processText/toolCalls/toolRuns/usage` |
| 15 | 自定义协议上下文中的 `toolRuns` 只有结果文本，没有工具生成的图片 `imagePng` | 中转链路下工具生成图片不会回传；文档说明为已知限制 |

---

## 3. 总体架构

### 3.1 组件

| 组件 | 位置 | 职责 |
|---|---|---|
| 客户端插件 | `client/`（打包为 zip） | 注册自定义协议 + 提供商预设；构建中转请求；映射 SSE 事件；记录会话映射；同步拉取并合并服务器已完成的轮次；提供面板与聊天栏动作 |
| 中转服务器 | `server/` | Token 鉴权；会话/轮次/消息/事件日志持久化；上游协议适配（OpenAI Chat / Responses / Anthropic）；后台生成与断线续跑；SSE 流式；同步查询；OpenAI 兼容辅助接口 |
| 协议文档 | `docs/PROTOCOL.md` | 两端共享的线上契约（阶段 0 产物，唯一事实来源） |
| 打包/测试脚本 | `scripts/` | 打客户端 zip；用 Node 模拟 AICT 宿主跑纯函数/适配器测试；服务器集成测试 |

### 3.2 仓库目录规划

```text
AICT-Chat-Server-Plugin/
├── docs/
│   ├── PLAN.md                 # 本文档
│   └── PROTOCOL.md             # 线协议契约（阶段 0 产出）
├── client/
│   ├── plugin.json             # AICT 插件清单
│   ├── main.js                 # 入口：provider/protocol/hooks/action/panel handler + 同步引擎
│   └── ui/index.html           # 状态/测试连接/手动同步面板（经 AictPanel.call）
├── server/
│   ├── package.json
│   ├── tsconfig.json
│   ├── config.example.json     # 上游模型路由、Token、端口、DB、超时
│   ├── src/
│   │   ├── index.ts            # 启动、路由挂载
│   │   ├── config.ts
│   │   ├── auth.ts
│   │   ├── db.ts               # SQLite 建表/迁移
│   │   ├── store.ts            # 会话/消息/轮次/事件/修订号读写
│   │   ├── relay/
│   │   │   ├── turns.ts        # 轮次状态机、后台任务、幂等
│   │   │   ├── events.ts       # 事件日志、订阅广播、SSE 输出
│   │   │   └── sync.ts         # 增量拉取
│   │   ├── upstream/
│   │   │   ├── types.ts        # 统一消息/工具/事件模型
│   │   │   ├── normalize.ts    # AICT history ↔ 统一模型
│   │   │   ├── openaiChat.ts
│   │   │   ├── openaiResponses.ts
│   │   │   └── anthropic.ts
│   │   └── routes/
│   │       ├── turns.ts
│   │       ├── sync.ts
│   │       ├── openaiCompat.ts # /chat/completions、/models
│   │       └── health.ts
│   └── test/
└── scripts/
    ├── build-client-zip.sh
    └── test-client.mjs         # Node 中模拟 AICT 全局对象加载 main.js
```

### 3.3 主链路时序

```text
用户发消息
  └─ AICT beforeRequest 钩子 ──► 插件记录 currentSessionId（不联网）
  └─ AICT 构建上下文 history / tools / systemPrompt
  └─ 自定义协议 buildRequest(ctx, api)
        ├─ 解析 sessionId / turnId / round / requestId / purpose
        ├─ 记录 sessionId → 同步映射到 plugin storage
        └─ 返回 { url: {baseUrl}/turns, headers: Bearer token, body, stream: true }
  └─ 宿主 OkHttp POST /v1/turns（SSE）
        ├─ 服务器：幂等建/找 turn，启动后台生成任务，订阅事件
        ├─ 上游流式返回 → 归一化事件 → 写事件日志 + 更新消息 → SSE 下发
        └─ 插件 onEvent：轻量透传 text / reasoning / toolCalls / usage / done / error
  └─ AICT 正常渲染、落本地会话

客户端离线 mid-stream
  ├─ OkHttp 断开；AICT 助手消息标记 error/部分内容；onReply 不一定触发
  ├─ 服务器不中止上游任务：继续写事件日志，完成 turn 并更新 revision
  └─ 用户恢复后点「同步中转消息」或打开插件面板同步
        ├─ POST /v1/sync/pull（按会话映射 + 本地 revision 增量）
        ├─ 取回已完成/失败的 turn + assistantMessage
        └─ sessions.get → 按 userMessageId 定位/更新/补齐助手消息 → sessions.update
```

---

## 4. 线协议设计（详见后续 `docs/PROTOCOL.md`）

### 4.1 配置约定（单点配置）

在 AICT「提供商」页使用插件注册的提供商：

- **Base URL**：`https://your-relay.example.com/v1`（必须以 `/v1` 结尾，保证 AICT 自动摘要请求 `/v1/chat/completions` 与 `/v1/models` 正确命中）
- **API Key**：中转 Token（AICT Keystore 加密保存）
- **模型**：服务器 `models` 配置中的模型别名（插件预设默认提供 `auto`，服务器映射到默认模型；用户可在提供商页编辑模型列表补充别名）

插件设置仅保留行为开关：`autoSyncOnReply`、`restoreMissingSessions`、`maxSyncConversations`。

### 4.2 主中转接口：`POST {baseUrl}/turns`

请求头：

```http
Authorization: Bearer <relay-token>
Content-Type: application/json
X-Aict-Client: <deviceId>
```

请求体：

```json
{
  "version": 1,
  "purpose": "chat",                 // chat | title
  "clientId": "device-uuid",
  "conversationId": "aict-session-id",
  "turnId": "last-user-message-id",
  "requestId": "last-user-message-id:1",
  "round": 1,
  "model": "deepseek-chat",          // 服务器配置的别名
  "systemPrompt": "...",
  "params": {},
  "tools": [
    { "name": "draft", "description": "...", "parameters": { "type": "object", "properties": {} } }
  ],
  "messages": [
    {
      "id": "msg-id",
      "role": "user",
      "content": "...",
      "reasoning": "",
      "processText": "",
      "toolCalls": [
        { "id": "call_1", "name": "draft", "arguments": "{\"content\":\"...\"}" }
      ],
      "toolRuns": [
        { "id": "call_1", "name": "draft", "arguments": "{...}", "status": "success", "result": "...", "error": null }
      ],
      "attachments": [
        { "type": "text", "name": "a.txt", "mime": "text/plain", "text": "..." }
      ]
    }
  ],
  "stream": true
}
```

约定：

- `conversationId = AICT sessionId`（服务器按 `owner + conversationId` 隔离存储）。
- `turnId = 当前轮用户消息 id`（同一用户提问的工具多轮复用同一个 `turnId`）。
- `round`：从 history 中最后一条 user 消息之后、带 `toolCalls` 的 assistant 消息数量 + 1。
- `requestId = turnId + ":" + round`，作为幂等键。
- `purpose = "title"` 时服务器不落库、不建会话，只做无状态转发。
- v1 附件处理：`TEXT` 附件按 AICT 同款 `<file name="...">` 形式内联进 content；出现非 TEXT 附件则 `buildRequest` 直接抛错并提示暂不支持。

响应（`text/event-stream`，与 AICT 自定义协议事件一一对应）：

```text
: ping                                   # 每 10–15 秒保活（宿主会忽略注释行）

data: {"seq":1,"type":"text","delta":"你"}

data: {"seq":2,"type":"reasoning","delta":"思考过程"}

data: {"seq":3,"type":"toolCalls","calls":[{"id":"call_1","name":"reply","arguments":"{\"content\":\"最终答复\"}"}]}

data: {"seq":4,"type":"usage","usage":{"prompt_tokens":100,"completion_tokens":50,"total_tokens":150,"reasoning_tokens":0,"cached_tokens":0}}

data: {"seq":5,"type":"done","finishReason":"stop"}

data: {"seq":6,"type":"error","message":"上游错误信息"}
```

- 每个事件带单调递增 `seq`（按 `requestId` 维度），便于重放与排查。
- HTTP 错误返回 OpenAI 风格：`{"error":{"message":"...","type":"...","code":"..."}}`，便于 AICT `extractErrorMessage` 提取。
- 幂等：相同 `requestId` 重复请求时——流式中则附着并从头重放事件日志再转直播；已完成则重放事件日志；失败则重放错误事件（不重复调用上游）。

### 4.3 同步接口：`POST {baseUrl}/sync/pull`

请求：

```json
{
  "deviceId": "device-uuid",
  "conversations": [
    { "id": "aict-session-id-1", "sinceRevision": 12 },
    { "id": "aict-session-id-2", "sinceRevision": 0 }
  ],
  "limit": 100
}
```

响应：

```json
{
  "serverTime": 1766800000000,
  "conversations": [
    {
      "id": "aict-session-id-1",
      "revision": 15,
      "hasMore": false,
      "turns": [
        {
          "turnId": "user-msg-id",
          "userMessageId": "user-msg-id",
          "status": "completed",
          "model": "deepseek-chat",
          "providerName": "AICT 中转",
          "revision": 15,
          "updatedAt": 1766800000000,
          "assistantMessage": {
            "id": "srv_msg_xxx",
            "role": "assistant",
            "content": "最终答复正文",
            "reasoning": "思考内容",
            "processText": "工作过程文本",
            "toolCalls": [],
            "toolRuns": [],
            "usage": { "promptTokens": 100, "completionTokens": 50, "totalTokens": 150, "reasoningTokens": 0, "cachedTokens": 0 },
            "createdAt": 1766800000000,
            "updatedAt": 1766800000000,
            "error": null
          }
        }
      ]
    }
  ]
}
```

- `revision`：会话级单调递增；每次消息最终化/更新时递增；`turn.revision` 记录该轮最后变更时的会话 revision。
- `sinceRevision = 0` 返回该会话全部 turn（分页 `hasMore`）。
- `status`：`completed` / `failed` / `interrupted`（客户端按状态决定是否覆盖本地）。
- 额外接口（调试/运维，非主链路）：
  - `GET {baseUrl}/health` → `{ok:true, version, time}`
  - `GET {baseUrl}/conversations/{id}` → 服务端规范会话（面板排查用）
  - `DELETE {baseUrl}/conversations/{id}` → 删除服务端会话数据（隐私/清理，阶段 3 可加）

### 4.4 OpenAI 兼容辅助接口（必须实现）

用于 AICT 宿主绕过自定义协议的请求：

- `GET {baseUrl}/models`：返回 `{object:"list", data:[{id, object:"model", owned_by:"relay"}]}`，供「获取模型列表」。
- `POST {baseUrl}/chat/completions`：无状态转发（自动上下文摘要会打到这里），不落库、不产生 turn；支持 `stream:true`，把上游 OpenAI SSE 归一化后返回；模型别名同样走服务器路由。
- 鉴权同样用 Bearer Token；这两条路径不是会话同步对象。

---

## 5. 服务器端设计

### 5.1 技术选型（建议）

- **运行时**：Node.js 20+ / TypeScript（与客户端 JS 插件同语言栈，方便共享事件模型与协议常量）
- **HTTP**：Fastify（轻量、流式响应支持好）
- **存储**：SQLite（WAL 模式，`better-sqlite3`；单文件部署；后续可换 Postgres）
- **上游 HTTP**：内置 `fetch` + `ReadableStream` 手写 SSE 解析（或 `undici`）
- **测试**：Node 内置测试运行器 / vitest + 本地 Mock 上游
- 备选：Python FastAPI + sqlite3 + httpx（若更偏好 Python 可替换，不影响协议）

### 5.2 配置

`config.json` + 环境变量占位（`${ENV_NAME}`），示例字段：

```json
{
  "server": {
    "port": 8787,
    "dbPath": "./data/relay.db",
    "sseHeartbeatMs": 12000,
    "upstreamConnectTimeoutMs": 15000,
    "upstreamIdleTimeoutMs": 300000,
    "maxBodyBytes": 2097152,
    "maxConcurrentTurnsPerOwner": 3
  },
  "tokens": [
    { "token": "${RELAY_TOKEN}", "owner": "me", "label": "my-phone" }
  ],
  "defaultModel": "deepseek-chat",
  "models": {
    "auto": { "alias": "deepseek-chat" },
    "deepseek-chat": {
      "protocol": "openai-chat",
      "baseUrl": "https://api.deepseek.com/v1",
      "apiKey": "${DEEPSEEK_API_KEY}",
      "model": "deepseek-chat"
    },
    "claude-sonnet": {
      "protocol": "anthropic",
      "baseUrl": "https://api.anthropic.com",
      "apiKey": "${ANTHROPIC_API_KEY}",
      "model": "claude-sonnet-4-5",
      "maxTokens": 4096
    }
  }
}
```

- 上游地址、Key、模型路由只来自服务器配置，客户端不能传入 URL 或 Key（防 SSRF / Key 泄露）。
- `models` 白名单外直接 404/400；`auto` 映射到 `defaultModel`。
- 默认不打印请求/响应正文和 Token；错误日志脱敏。

### 5.3 数据模型（SQLite）

| 表 | 关键字段 | 说明 |
|---|---|---|
| `conversations` | `id`（owner+会话复合主键）、`owner`、`client_conversation_id`、`title`、`model`、`revision`、`created_at`、`updated_at` | 会话规范记录；`revision` 每次变更 +1 |
| `messages` | `id` PK、`conversation_id`、`turn_id`、`role`、`content`、`reasoning`、`process_text`、`tool_calls_json`、`tool_runs_json`、`meta_json`、`status`、`seq`、`created_at`、`updated_at` | 规范消息；客户端消息用客户端 id，服务器生成的助手消息用 `srv_msg_*` |
| `turns` | `id`（=turnId）PK、`conversation_id`、`user_message_id`、`assistant_message_id`、`status`（`streaming`/`awaiting_client`/`completed`/`failed`/`interrupted`）、`model`、`error`、`revision`、`created_at`、`updated_at` | 一轮用户提问 + 一条助手消息（工具多轮共用） |
| `turn_requests` | `id`（=requestId）PK、`turn_id`、`round`、`status`、`finish_reason`、`error`、`started_at`、`finished_at` | 每次模型调用（含工具轮次）的状态与幂等依据 |
| `turn_events` | `request_id`、`seq`、`type`、`data_json`、`created_at`，PK(`request_id`,`seq`) | 流式事件日志，用于重放、续传、幂等 |
| `schema_meta` | `version` | 迁移版本 |

> 说明：`messages.seq` 保证会话内顺序；同步按 `turns.revision > sinceRevision` 过滤。

### 5.4 轮次状态机与后台生成

```text
POST /v1/turns(requestId)
  ├─ 已存在同 requestId?
  │    ├─ 流式中 → 订阅直播 + 重放已有事件
  │    ├─ 已完成 → 重放事件日志
  │    └─ 失败   → 重放 error 事件
  └─ 新建：
       1. 校验 token / 模型别名 / 请求体（上限 2MB）
       2. 建/找 conversation（按 owner + conversationId）
       3. 合并客户端 messages（按 id upsert；toolCalls/toolRuns 允许更新）
       4. 建/找 turn、assistantMessage（占位）
       5. 创建 request 记录（streaming）
       6. 启动**独立后台任务**调用上游（不绑定 HTTP 连接生命周期）
       7. 当前 HTTP 响应订阅该 request 的事件（可多订阅者）

后台任务：
  for event in upstream:
     归一化 → 追加 turn_events(seq++) → 更新工作态消息（节流写库）
     → 广播给订阅者（写失败仅移除订阅者，不中断任务）
  最后：
     text/reasoning 完成 → 若存在 reply 工具调用，提取其 content 为最终答复
     更新 assistant 消息（content/reasoning/processText/toolCalls/toolRuns/usage/status）
     conversation.revision++；turn.revision = 当前 revision
     turn.status = completed / awaiting_client（本轮以 toolCalls 结束时）/ failed
     广播 done 或 error，关闭 SSE

客户端断连处理：
  res.raw.on('close') → 仅取消该 SSE 订阅，不 abort 上游 AbortController
```

- **进程重启恢复**：启动时把仍为 `streaming` 的 request/turn 标记为 `interrupted`，保留已落库的部分内容与事件日志，同步可下发。
- **上游超时**：连接超时 15s、空闲超时 300s；超时触发 error 事件并落库为 `failed`。
- **并发约束**：同一 `conversationId` 串行；同一 `turnId` 已有 active request 时，新 round 返回 409 `turn_busy`（正常工具循环不会撞上）；每 owner 最大并发轮次可配置。
- **后端健壮性**：所有事件写库放在事务中；内容增量写库做节流（如 200ms 或每 2KB），`done/error` 时强制刷盘。

### 5.5 历史合并与上游上下文

客户端发来的 `history` 是 AICT 裁剪后的窗口，服务器维护规范历史，合并策略：

1. 以客户端 `messages` 为输入，按 `id` 对规范 `messages` 做 upsert（新增用户消息、更新当前轮助手占位与 `toolCalls/toolRuns/processText`）。
2. 构造上游上下文时：
   - 优先使用规范历史；
   - 若客户端窗口的第一条消息 id 能在规范历史中定位，则从该位置起取规范历史（这样能把“客户端离线期间服务器已完成、但客户端还没同步到的助手回复”补进上下文）；
   - 定位不到则使用客户端 `messages` 全量（首次引导/分支场景）。
3. 将统一消息模型转换为上游格式：
   - 带 `toolCalls` 的助手消息展开为“助手 tool_calls + 逐条工具结果”（OpenAI）或 `tool_use/tool_result` 内容块（Anthropic），与 AICT 内置协议的序列化规则保持一致；
   - `reasoning/processText` 不作为上游正文，忽略（可由配置决定不发送）。
4. 服务器暂不做完整 token 预算；v1 依赖客户端已做预算的窗口 + 规范历史中仅补入必要缺失轮次。阶段 3 可加服务端 token 估算与裁剪。
5. 模型 `params`：合并客户端 `params` 时过滤受保护键（`model/messages/stream/tools/system/temperature 等按上游协议白名单/黑名单处理`），与 AICT 内置 `mergeParams` 语义一致。

### 5.6 上游适配器

统一内部事件模型：

```ts
type RelayEvent =
  | { type: "text"; delta: string }
  | { type: "reasoning"; delta: string }
  | { type: "toolCalls"; calls: { id: string; name: string; arguments: string }[] }
  | { type: "usage"; usage: Usage }
  | { type: "done"; finishReason: string }
  | { type: "error"; message: string };
```

适配器职责：

- **OpenAI Chat**（v1 必做）：`/chat/completions`，SSE 解析 `choices[].delta.content/reasoning_content/reasoning/tool_calls[]`、`usage`、`finish_reason`；工具调用按 index 聚合完整后一次性发 `toolCalls`。
- **Anthropic**（v1 必做或 M3 前完成）：`/v1/messages`，解析 `content_block_start/delta`（text/thinking/tool_use/input_json_delta）、`message_delta.usage`、`message_stop`。
- **OpenAI Responses**（M3 可选）：`/responses`，解析 `response.output_text.delta`、`response.reasoning_summary_text.delta`、`function_call_arguments.delta`、`response.completed`。
- 统一请求转换：system、messages（含工具调用展开）、tools 定义、stream、params。
- 工具结果：`reply` 工具调用保留给客户端执行（AICT 在客户端本地执行 `reply`），服务器同时把 `reply.arguments.content` 记为最终答复候选。

### 5.7 安全与运维

- Bearer Token 常量时间比较；Token → owner；请求日志只记 `owner/path/model/turnId/耗时/状态`，不记正文与 Token。
- 请求体上限、事件队列/并发限制、每 Token 简单速率限制（如 60 req/min，可配置）。
- 只允许配置内上游 URL；禁止客户端指定 `baseUrl`、API Key、Header 透传到上游（固定允许的额外 Header 白名单）。
- 会话数据保留：支持 `DELETE /v1/conversations/{id}`；文档声明数据落盘位置与备份/清理方式。
- 部署文档：环境变量、反向代理 HTTPS、systemd/Docker 示例（阶段 3 补 Dockerfile）。
- 监听 0.0.0.0 时明确提示仅在局域网或反代 TLS 后暴露。

---

## 6. 客户端插件设计

### 6.1 清单 `plugin.json`

```json
{
  "schemaVersion": 1,
  "id": "com.aict.chat.relay",
  "name": "AICT 对话中转",
  "version": "1.0.0",
  "description": "把 AICT 对话转发到自建中转服务器，支持服务端维护会话/流式与离线同步",
  "minHostVersion": "6.0.0",
  "runtime": "js",
  "entry": "main.js",
  "permissions": ["providers", "network", "sessions", "hooks", "storage", "ui"],
  "networkDomains": ["*"],
  "settings": [
    { "key": "autoSyncOnReply", "label": "答复后尽力自动同步", "type": "switch", "default": "true" },
    { "key": "restoreMissingSessions", "label": "恢复本地不存在的服务器会话", "type": "switch", "default": "false" },
    { "key": "maxSyncConversations", "label": "单次同步会话上限", "type": "number", "default": "30" }
  ],
  "panels": [
    { "id": "relay", "title": "中转与同步", "entry": "ui/index.html" }
  ]
}
```

> `networkDomains: ["*"]` 是因为服务器地址由用户在提供商页自行填写；若只服务固定域名可收紧为具体域名。

### 6.2 提供商标识与配置

- 协议：`AICT.registerProtocol({ id: "relay", name: "AICT 中转协议", buildRequest, onEvent, onResponse })`
- 提供商预设：`AICT.registerProvider({ id: "relay", name: "AICT 中转", protocol: "plugin:relay", baseUrl: "http://127.0.0.1:8787/v1", models: [{ id: "auto", name: "自动（服务器默认）", reasoning: true }] })`
- 用户在 AICT 提供商页编辑该提供商：Base URL、API Key（= 中转 Token）、模型列表。
- 插件同步/面板读取配置：
  1. `api.providers.list()` 找 `pluginId === "com.aict.chat.relay"` 且 `pluginProtocolId === "relay"` 的提供商，取 `baseUrl` 与 `id`；
  2. `api.providers.getApiKey(providerId)` 取 Token。
- 主请求 `buildRequest` 直接从 `ctx.provider.baseUrl`、`ctx.apiKey` 取值，不依赖 storage 存 Token。

### 6.3 自定义协议适配器

#### `buildRequest(ctx, api)`

1. **识别请求类型**：
   - 若 `ctx.systemPrompt` 包含“会话标题生成器”且 history 仅有 1 条 user 消息 → `purpose = "title"`，不带 conversationId/turnId；
   - 否则为 `purpose = "chat"`。
2. **定位会话**：
   - 从顶层变量 `currentSessionId`（由 `beforeRequest` 写入）取；
   - 兜底：用 `api.sessions.list()` 查找包含最后一条 user 消息 id 的会话；
   - 再兜底：`"adhoc_" + hash(history[0].id)`。
3. **计算 turn / round**：
   - `userIdx` = history 中最后一条 `role === "user"` 的下标；`turnId = history[userIdx].id`；
   - `round` = userIdx 之后带 `toolCalls` 的 assistant 消息数 + 1；
   - `requestId = turnId + ":" + round`。
4. **校验附件**：出现非 `text` 附件直接抛明确错误；`text` 附件内联进对应 user content（与 AICT `<file name="...">` 一致）。
5. **记录映射**：在 storage 的 `relay.sessions` 中 upsert `sessionId → { lastRevision?, updatedAt }`；存 `relay.deviceId`（首次生成 UUID）。
6. **构建 body**：`version/purpose/clientId/conversationId/turnId/requestId/round/model/systemPrompt/params/tools/messages/stream`。
   - `model = ctx.model.id`（原样传别名，`auto` 由服务器解析）；
   - `params = ctx.model.params || {}`；
   - `messages` 映射 history 字段（不携带本地附件路径以外的二进制）。
7. 返回：
   ```js
   {
     url: baseUrl.replace(/\/+$/, "") + "/turns",
     method: "POST",
     headers: {
       "Content-Type": "application/json",
       "Authorization": "Bearer " + ctx.apiKey,
       "X-Aict-Client": deviceId
     },
     body: JSON.stringify(payload),
     stream: true,
     state: { conversationId, turnId, requestId, lastSeq: 0, done: false }
   }
   ```

#### `onEvent(event, state, api)`

- 解析服务器 JSON 事件；忽略未知类型（如 `meta`）；校验 `seq` 递增（重复/乱序仅记录日志，不阻断）。
- 映射为 AICT 事件：
  - `text` / `reasoning` → 原样；
  - `toolCalls` → `{type:"toolCalls", calls}`；
  - `usage` → `{type:"usage", usage}`；
  - `done` → 标记 `state.done = true`，返回 `done`；
  - `error` → 返回 `error` 并结束。
- 状态极轻量：只维护 `lastSeq/done`；不写 storage、不发网络请求（避免阻塞 `onEvent` 串行队列）。
- 返回 `{ events: [...], state }`。

#### `onResponse(body, state, api)`

- 兜底处理非流式响应：按 OpenAI 兼容 chunk 或服务器 JSON 转成 AICT 事件；v1 主链路使用 `stream: true`。

### 6.4 钩子

| 钩子 | 逻辑 | 约束 |
|---|---|---|
| `beforeRequest` | 记录 `currentSessionId = ctx.sessionId`（顶层变量）；同时写 storage `relay.lastSessionId` 兜底；返回 `null` | 纯内存/一次轻量 storage，不联网 |
| `onReply` | 若 `config.autoSyncOnReply` 开启：尽力执行一次短超时同步（如 5s），失败静默记日志 | 仅作为补充；v6.0.0 普通文本答复不派发该事件，不能作为唯一同步入口 |
| `onSessionDelete` | 从本地映射移除该会话（可选：阶段 3 同步删除服务器会话） | 不阻塞 |

> 不在 `onError` / `onContextBuild` / `afterTool` 中做网络同步：这些钩子与流式共用单线程，会阻塞主链路。

### 6.5 同步引擎

#### 存储键（`ctx.storage`）

```text
relay.deviceId           // UUID
relay.sessions           // JSON: { [sessionId]: { lastRevision: number, addedAt: number } }
relay.lastSyncAt         // 时间戳
relay.lastSyncError      // 最近一次错误信息
```

#### 同步流程 `syncNow(api, opts)`

1. 防重入：顶层 `syncing` 标志；正在同步则直接返回。
2. 读取配置：`providers.list()` + `getApiKey()` 得到 `baseUrl` 与 Token；缺失则报错提示配置提供商。
3. 取映射会话列表（按 `maxSyncConversations` 截断），组装 `{id, sinceRevision}`；一次性或分批 `ctx.http({ method:"POST", url: baseUrl + "/sync/pull", headers, body, timeoutMs: 15000 })`。
4. 对返回的每个会话：
   - 若该 `sessionId` 正在本地流式中（内存 `activeTurns` 守卫）→ 跳过本轮，保留旧 revision；
   - `api.sessions.get(sessionId)` 取本地会话；不存在时：
     - `restoreMissingSessions = true` → 用服务器 turn 重建会话（`api.sessions.create`，带 `id`/messages/标题）；
     - 否则跳过并推进 revision（避免反复拉取）。
   - 逐 turn 合并（见下）；
   - 有变更则 `api.sessions.update({ id, messages: mergedMessages })`；
   - 成功后更新 storage 中该会话的 `lastRevision = conversation.revision`（逐会话持久化，防止中途崩溃重复/漏同步）。
5. 更新 `lastSyncAt`；返回统计 `{ syncedSessions, updatedTurns, insertedMessages, skipped }` 供面板/提示展示。

#### 单 turn 合并算法（幂等）

以 `turn.userMessageId` 定位本地用户消息下标 `ui`：

- 若找不到该用户消息：
  - 若会话为空或该 turn 时间晚于本地最后消息 → 追加用户消息 + 助手消息；
  - 否则说明会话分支/编辑导致本地结构变化 → 仅记录日志并跳过（不破坏本地）。
- 助手槽位：`ui + 1` 若为 `assistant` 则视为该轮助手消息；否则在 `ui + 1` 插入新助手消息。
- 按 `status` 处理：
  - `completed`：
    - 若本地助手消息 `content` 与服务端一致且无 `error/stopped` → 跳过（幂等）；
    - 否则覆盖 `content/reasoning/processText/usage`；服务端有 `toolCalls/toolRuns` 时同步；清空 `error`、`stopped=false`；填入 `modelId/providerName`；保留本地 `id`（若为新建则用服务端 id）、`toolRuns` 中服务端没有的本地扩展字段谨慎保留。
  - `failed` / `interrupted`：
    - 仅在本地助手消息缺失、为空或本地有 `error` 时填入服务端部分内容与错误文案；
    - 若本地已有更完整的重试结果，不覆盖。
- 只在 `completed` 时严格以服务器为准；其他状态“只补缺不覆盖”。

#### 同步入口（UX）

1. **聊天栏动作按钮**（主入口）：`AICT.registerAction({ id: "sync_now", title: "同步中转消息", placement: "chat", run(ctx) })` → 调 `syncNow`，`ctx.notify("已同步 N 条")`。
2. **插件面板**：显示服务地址/Token 是否已配置、模型列表（服务器 `/models`）、当前映射会话数、上次同步时间/错误、操作按钮「测试连接」「立即同步」「刷新状态」；面板经 `AictPanel.call` 调插件 handler，handler 使用 `ctx.http`，面板本身不直接联网。
3. **可选**：`onReply` 后置短超时自动同步；`restoreMissingSessions` 开启时支持恢复本地已删除但服务器仍保留的会话。

> 诚实说明：AICT 插件没有「应用启动」「会话打开」或后台定时钩子，因此无法做到“一回应用就自动同步”；v1 以动作按钮/面板触发 + 在线答复后补充同步为准。

### 6.6 已知限制（客户端）

- 二进制附件不支持；工具生成图片不随中转同步。
- 离线期间若处于工具调用轮次，服务器会停在 `awaiting_client`/`interrupted`，插件无法自动代替用户继续执行工具并重启生成 → v1 同步只恢复已完成文本答复；建议长离线场景对纯文本会话使用，或联网后重试该轮。
- 客户端本地上下文管理先于中转执行：历史窗口被裁剪/摘要；服务器规范历史会补齐缺失助手回复，但若服务器历史过长可能触发上游窗口限制（阶段 3 加服务端预算）。
- 插件单线程：手动同步大历史会话时可能短暂推迟同插件的 `onEvent`（建议面板/动作同步时跳过当前正在流式的会话，分批拉取）。

---

## 7. 关键风险与对策

| 风险 | 对策 |
|---|---|
| 标题生成污染会话 | `purpose=title` 检测 + 服务器不落库；标题 history 单条 user 消息时二次校验 |
| 自动摘要绕过自定义协议 | 服务器提供 `/v1/chat/completions` 无状态 OpenAI 兼容转发；`/v1/models` 支持拉模型 |
| 客户端离线导致的重复/缺失助手消息 | 以 `userMessageId` 定位 turn；服务器规范历史 + 会话 `revision` 增量拉取；合并幂等 |
| 同步与本地生成并发 | 内存 `activeTurns` 守卫，跳过当前流式会话；`onEvent` 内绝不写库/联网 |
| 服务器重启丢失在途生成 | 事件日志与节流写库，重启后标记 `interrupted` 并保留部分内容；客户端可重试 |
| 工具工作流最终正文在 `reply` 参数里 | 服务器解析 `toolCalls` 中 `reply.arguments.content` 作为最终 content；`processText` 单独保存 |
| 插件网络白名单被绕开/配置复杂 | 清单 `networkDomains: ["*"]` + 文档安全说明；Token 存 AICT 加密 Key；服务器只存上游 Key |
| 服务器明文对话隐私 | 自托管 + HTTPS 反代 + 可选会话删除接口 + 默认不记录正文日志；文档明确告知 |
| 长流断连/超时 | SSE 心跳 10–15s；服务器上游空闲超时；事件幂等重放；客户端同步兜底 |

---

## 8. 实施路线

### 阶段 0：契约先行

- 写 `docs/PROTOCOL.md`：请求/响应/事件/错误码/幂等/同步合并规则。
- 搭目录骨架、示例配置、客户端 zip 打包脚本。

**验收**：协议文档评审通过；`client/plugin.json` 可被 AICT 识别（占位 `main.js` 能注册 provider/protocol）。

### 阶段 1：服务器核心 + 在线直通

- 服务器：鉴权、配置、SQLite schema、`POST /turns`（SSE）、OpenAI Chat 上游适配、后台任务 + 事件日志 + 幂等、`/v1/chat/completions`、`/v1/models`、`/health`、`/sync/pull` 读接口。
- 客户端：`main.js` 注册 provider/protocol；`buildRequest`/`onEvent`/`onResponse`；`beforeRequest` 记录 sessionId；标题识别；附件校验；在线流式对话。
- 测试：Mock 上游（可控文本/推理/工具调用/错误/慢流）集成测试；客户端纯函数 Node 模拟测试。

**验收**：AICT 中选择中转提供商可正常流式对话（文本、推理、usage）；标题生成不污染服务器会话；自动摘要和模型列表请求可用；断网重连后能拉回已完成文本答复。

### 阶段 2：离线可靠性与同步闭环

- 服务器：客户端断连不中止上游；重复 `requestId` 挂载/重放；重启恢复 `interrupted`；工具轮次 `awaiting_client` 状态；同步合并所需 revision 与 turn 输出。
- 客户端：同步引擎、storage 映射、动作按钮、面板 UI、合并与冲突规则、`onReply` 补充同步、活跃会话保护。
- 测试：断网 mid-stream、杀进程后同步、重复同步幂等、并发会话、服务器重启、错误状态合并。

**验收**：飞行模式中途断网/杀 App，服务器完成生成；恢复后点击同步，本地会话补齐完整助手消息且无重复；已同步内容再次同步不变；当前流式会话不被同步破坏。

### 阶段 3：协议扩展与加固

- Anthropic / OpenAI Responses 上游适配器；工具工作流完整回归（draft/reply、run_js、多工具轮）。
- 二进制附件：客户端用 `files.readBase64` 读取后上传（分片/大小限制），服务器转上游 data URL；评估 45s 协议超时与内存占用后决定是否上线。
- 服务端上下文预算/裁剪；会话删除同步；Dockerfile/部署文档；限流与审计增强。
- 若后续 AICT 宿主开放后台同步/生命周期钩子，再接入自动同步。

---

## 9. 测试计划

### 9.1 服务器自动化测试

- **单元**：鉴权与 owner 隔离；模型别名解析；受保护参数过滤；OpenAI/Anthropic 请求转换（含 toolCalls/toolRuns 展开）；SSE 事件聚合；`reply` 内容提取；历史 upsert；revision 与同步过滤。
- **集成（Mock 上游）**：
  1. 普通文本流 + reasoning + usage 正常落库与 SSE 输出；
  2. 客户端中途断开，任务继续并完成，`sync/pull` 可取到完成消息；
  3. 相同 `requestId` 并发/重试只调用一次上游，重放事件一致；
  4. 工具轮次：第一轮返回 `toolCalls` → `awaiting_client`；第二轮带 `toolRuns` 更新同一助手消息并完成；
  5. 服务器重启：在途请求被标记 `interrupted`，部分内容可同步；
  6. `purpose=title` 不建会话；`/chat/completions` 不落库；`/models` 返回别名；
  7. 鉴权失败 401、未知模型 400、请求体超限 413、并发超限 429。

### 9.2 客户端测试

- 用 Node `vm` 注入假的 `AICT` 与 `api`（storage/providers/sessions/http），加载 `main.js`：
  - `buildRequest`：sessionId 来源优先级、turnId/round/requestId、标题识别、文本附件内联、二进制附件报错、URL/Token 构造；
  - `onEvent`：各事件映射、未知事件忽略、seq 异常处理；
  - 合并算法：缺失助手补齐、部分/错误覆盖、已完成幂等跳过、本地更完整不覆盖、分支会话跳过；
  - 同步引擎：批量/分页、revision 推进、失败不推进、重入保护。
- 面板 handler：`test_connection` / `sync_now` / `status` 返回结构。

### 9.3 真机手工验收（AICT Android）

1. 安装 zip、授予权限、配置中转提供商（Base URL 以 `/v1` 结尾、Token、模型别名），面板测试连接通过。
2. 普通对话：流式文本、reasoning、usage 正常；标题生成后服务器无多余会话。
3. 工具会话（draft/reply）：在线一轮完整，最终正文正确（服务器从 `reply` 参数提取）。
4. 离线同步：发送后立刻飞行模式/杀进程 → 服务器日志确认继续完成 → 恢复网络 → 点「同步中转消息」→ 助手消息完整、无重复、error 消失；再次同步无变化。
5. 自动摘要/获取模型列表：触发长对话压缩与拉取模型，均不报错。
6. 安全：错 Token 显示清晰报错；服务器日志无 Token/正文；删除会话接口生效（若实现）。

---

## 10. 待确认事项

1. **服务器技术栈**：建议 Node.js + TypeScript + Fastify + SQLite；是否接受，或偏好 Python FastAPI / Go？
2. **部署与存储**：单文件 SQLite 是否足够，还是需要 Postgres？是否需要 Docker 交付？
3. **Token 模型**：v1 单/多静态 Token → owner 是否够用？是否需要管理端/自助注册？
4. **首版范围**：v1 先做“文本对话 + 在线工具 + 离线文本同步”是否可接受？二进制附件与离线工具续跑是否放阶段 3？
5. **同步触发**：接受“聊天栏动作 + 面板 + 在线答复后补充同步”的手动/半自动方式吗（受 AICT 插件无后台生命周期限制）？

---

## 11. 实现状态（落地记录）

- **已实现**：
  - 客户端插件 `client/`（`plugin.json`、`main.js`、`ui/index.html`）与可导入包 `dist/aict-chat-relay.zip`。
  - 服务器端 `server/`：鉴权、配置/模型路由、SQLite（`node:sqlite`）、轮次引擎、后台生成与断连续跑、事件日志与幂等重放、同步接口、OpenAI 兼容 `/chat/completions` 与 `/models`、会话查询/删除、启动恢复。
  - 上游适配：OpenAI Chat、Anthropic、OpenAI Responses（基础流式与工具调用）。
  - 测试：服务器测试（12 项）、客户端测试（11 项）、端到端测试（2 项，含独立服务器子进程与离线补齐）。
- **与规划的落地差异**：
  - 服务器采用 Node.js 24 内置 `node:http` + `node:sqlite` + 原生 TypeScript 类型剥离，**零第三方依赖**（未引入 Fastify / better-sqlite3）；因此要求 Node.js >= 24。
  - 同步接口按“每会话 `revision` 增量 + turn/assistantMessages 列表”实现；turn 可含多条助手消息（工具多轮各一条），与 AICT 会话实际结构一致。
  - 客户端同步入口为聊天栏动作 + 面板；`onReply` 自动同步仅作为工作流路径的补充，`onError` 钩子用于尽快清除活跃会话守卫。
- **后续可选**：
  - 二进制附件（Base64 上传与大小限制）、服务端上下文预算/裁剪、离线工具轮次自动续跑、多设备并发会话策略、Dockerfile/部署脚本。
