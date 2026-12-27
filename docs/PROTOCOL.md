# 中转协议契约（v1）

> 适用：AICT 客户端插件 `com.aict.chat.relay`（v1.0.0） ↔ 中转服务器（v1.0.0）
> Base URL 规则：客户端填写 `http(s)://<host>:<port>/v1`。下文所有路径均相对 Base URL；服务器实际路径带 `/v1` 前缀（另提供无前缀 `/health` 兜底）。

## 1. 鉴权与通用约定

- 请求头：`Authorization: Bearer <token>`；`/health` 与 `/v1/health` 无需鉴权。
- 请求头 `X-Aict-Client: <deviceId>`（可选，用于日志排查）。
- 请求/响应主体均为 UTF-8 JSON，除 SSE 接口外。
- 错误响应统一为 OpenAI 风格：

```json
{ "error": { "message": "可读错误信息", "type": "error_code", "code": "error_code" } }
```

常见状态码：`400` 参数非法、`401` Token 错误、`404` 未知模型/会话/接口、`409` 轮次生成中或 requestId 冲突、`413` 请求体过大、`429` 并发过多、`502/504` 上游错误/超时。

## 2. 主中转接口：`POST /v1/turns`

### 2.1 请求体

```json
{
  "version": 1,
  "purpose": "chat",
  "clientId": "dev_xxx",
  "conversationId": "aict-session-id",
  "turnId": "last-real-user-message-id",
  "requestId": "turnId:round:payload-hash",
  "round": 1,
  "model": "deepseek-chat",
  "systemPrompt": "...",
  "params": { "temperature": 0.5 },
  "tools": [
    { "name": "draft", "description": "...", "parameters": { "type": "object", "properties": {} } }
  ],
  "messages": [
    {
      "id": "message-id",
      "role": "user",
      "content": "你好",
      "reasoning": "",
      "processText": "",
      "toolCalls": [{ "id": "call_1", "name": "draft", "arguments": "{\"content\":\"...\"}" }],
      "toolRuns": [
        { "id": "call_1", "name": "draft", "arguments": "{}", "status": "done", "result": "工具结果文本", "error": null }
      ]
    }
  ],
  "stream": true
}
```

字段约定：

| 字段 | 说明 |
| --- | --- |
| `purpose` | `chat`（默认）或 `title`。`title` 为无状态转发：不建会话/轮次、不落库、无需 `conversationId` |
| `conversationId` | 客户端 AICT 会话 id（`purpose=chat` 必填） |
| `turnId` | 当前轮真实用户消息 id；工具多轮复用同一 `turnId`。草稿重试时仍指向真实用户消息（非合成 nudge 消息） |
| `round` | 当前调用轮次，从 1 开始：历史中最后一条真实 user 后带 `toolCalls` 的 assistant 消息数 + 1 |
| `requestId` | 幂等键；客户端按 `turnId:round:hash(messages+systemPrompt+tools)` 生成，相同请求重试会重放事件日志 |
| `model` | 服务器配置的模型别名；`auto` 或省略时使用 `defaultModel` |
| `params` | 合并进上游请求体的参数（过滤 `model/messages/stream/stream_options/tools/system` 等受保护键） |
| `tools` | AICT 工具定义（`name/description/parameters`），服务器转换为上游 tools |
| `messages` | AICT 上下文窗口内的历史；含 `id/role/content/reasoning/processText/toolCalls/toolRuns` |
| 附件 | 客户端 v1 仅内联 `TEXT` 附件到 `content`（`<file name="...">`）；出现二进制附件时客户端直接报错、不发起请求 |

`messages` 里的 `toolRuns` 客户端使用 `result` 字段（AICT 自定义协议上下文格式）；`/sync/pull` 返回时使用 AICT 本地消息格式 `resultText`（见 §3）。

### 2.2 SSE 响应

响应头：`Content-Type: text/event-stream; charset=utf-8`、`Cache-Control: no-cache`、`X-Accel-Buffering: no`。每 10–15 秒发送注释行 `: ping` 保活；数据行格式 `data: <json>\n\n`：

```json
{"seq":1,"type":"text","delta":"你"}
{"seq":2,"type":"reasoning","delta":"思考过程"}
{"seq":3,"type":"toolCalls","calls":[{"id":"call_1","name":"reply","arguments":"{\"content\":\"最终答复\"}"}]}
{"seq":4,"type":"usage","usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15,"reasoning_tokens":0,"cached_tokens":0}}
{"seq":5,"type":"done","finishReason":"stop"}
{"seq":6,"type":"error","message":"上游错误信息"}
```

- `seq`：按 `requestId` 单调递增（从 1 开始），用于去重与重放。
- 事件类型与 AICT 自定义协议兼容：`text` / `reasoning` / `toolCalls` / `usage` / `done` / `error`。
- 一轮以工具调用结束（非 `reply`）时：先发 `toolCalls`，再发 `done` 且 `finishReason` 通常为 `tool_calls`；服务器将该轮标记为 `awaiting_client`，等待客户端执行工具后发起下一 `round`。
- `draft → reply` 工作流：若 `toolCalls` 含 `reply`，服务器把 `reply.arguments.content` 提取为最终 `content`，`processText` 保存普通过程文本，轮次直接 `completed`。
- 幂等：
  - 相同 `requestId` 且仍在流式中：重放已有事件日志并附上直播；
  - 已完成/失败：重放事件日志（含 `done` 或 `error`）后关闭，不重复调用上游；
  - 同一 `turnId` 存在其它流式请求时返回 `409 turn_busy`。

### 2.3 服务端落库与离线语义

- 服务器在客户端断开后**不中止**上游任务：继续读取上游、写事件日志与规范消息，完成后更新会话 `revision`。
- 上游 HTTP 非 2xx、超时、进程重启都会以 `error` 事件/`failed`/`interrupted` 状态落库，并保留已生成的部分内容。
- 服务端重启恢复：启动时将遗留 `streaming` 请求/轮次标记为 `interrupted`（错误文案“服务器重启，生成中断”），客户端可同步到部分内容。

## 3. 同步接口：`POST /v1/sync/pull`

### 3.1 请求

```json
{
  "deviceId": "dev_xxx",
  "conversations": [
    { "id": "aict-session-id-1", "sinceRevision": 0 }
  ],
  "limit": 100
}
```

- `sinceRevision`：客户端上次已成功合并的会话 revision；`0` 表示拉取该会话全部轮次。
- `limit`：每个会话单次最多返回的 turn 数（1–500，默认 100）。

### 3.2 响应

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
          "model": "up-model",
          "providerName": "deepseek-chat",
          "revision": 15,
          "updatedAt": 1766800000000,
          "error": null,
          "userMessage": { "id": "user-msg-id", "role": "user", "content": "你好", "createdAt": 1766800000000 },
          "assistantMessages": [
            {
              "id": "srv_msg_xxx",
              "role": "assistant",
              "assistantIndex": 0,
              "content": "最终答复",
              "reasoning": "思考",
              "processText": "",
              "toolCalls": [],
              "toolRuns": [],
              "usage": { "inputTokens": 10, "outputTokens": 5, "totalTokens": 15, "reasoningTokens": 0, "cachedTokens": 0 },
              "model": "up-model",
              "providerName": "deepseek-chat",
              "error": null,
              "status": "done",
              "createdAt": 1766800000000,
              "updatedAt": 1766800000000
            }
          ]
        }
      ]
    }
  ]
}
```

- 只返回 `turns.revision > sinceRevision` 的轮次；`hasMore` 为 `true` 时，响应 `revision` 为本次最后一条 turn 的 revision，客户端可继续拉取。
- 若会话不存在，返回 `{id, revision: 0, hasMore: false, turns: []}`（客户端不会报错）。
- `status` 取值：
  - `completed`：客户端以服务器结果为准，替换/对齐助手消息组；
  - `failed` / `interrupted` / `awaiting_client`：只补缺或填本地报错/空占位，不覆盖本地更完整内容。
- 一个 turn 可包含多条助手消息（工具多轮各自一条），按 `assistantIndex` 排序；客户端按“用户消息之后连续的助手消息组”逐条对齐。
- `usage`、`content`、`reasoning`、`processText`、`toolCalls`、`toolRuns` 字段名直接对应 AICT 本地 `ChatMessage`（角色写回时需使用 AICT 序列化的 `USER` / `ASSISTANT`）。

## 4. OpenAI 兼容辅助接口

### 4.1 `POST /v1/chat/completions`

用于 AICT 自动上下文摘要等绕过自定义协议、直接按 `provider.protocol` 请求的调用。**无状态、不落库**。

- 请求体兼容 OpenAI Chat Completions 基本字段：`model`（模型别名）、`messages`（`system/developer/user/assistant`，内容可为字符串或文本块数组）、`stream`、`tools` 及其它参数（透传给上游，受保护键过滤）。
- `stream: true`：返回标准 OpenAI SSE（`chat.completion.chunk`，含 `reasoning_content`/`content`、`usage` 块，最后 `data: [DONE]`）。
- `stream: false`（默认）：返回 `chat.completion` JSON（`choices[0].message.content`，可选 `reasoning_content`、`usage`）。
- 错误：非流式返回 JSON 错误；流式在流中输出 `{"error":{"message":"..."}}`。

### 4.2 `GET /v1/models`

返回服务器 `models` 配置中的全部别名：

```json
{ "object": "list", "data": [{ "id": "auto", "object": "model", "created": 0, "owned_by": "aict-relay" }] }
```

### 4.3 其它接口

| 接口 | 说明 |
| --- | --- |
| `GET /v1/health` / `GET /health` | `{ok:true, version, time}`，无鉴权 |
| `GET /v1/conversations` | `{conversations:["sessionId", ...]}` |
| `GET /v1/conversations/{id}` | 会话详情：`id/model/revision/turns/messages`（调试用） |
| `DELETE /v1/conversations/{id}` | 删除该 owner 下会话的全部数据，`{ok:true, deleted:id}` |

## 5. 客户端消息字段映射（摘要）

| AICT 自定义协议上下文（发往 `/turns`） | 服务器上游转换 | `/sync/pull` 返回（写回 AICT 本地） |
| --- | --- | --- |
| `role: "user" \| "assistant"` | system/user/assistant/tool 消息（含工具调用展开） | 写回时 `role: "USER" \| "ASSISTANT"` |
| `toolCalls[].arguments` 字符串 | OpenAI `tool_calls` / Anthropic `tool_use` / Responses `function_call` | 同名同格式 |
| `toolRuns[].result` | 作为工具结果回传上游 | 使用 `resultText`（兼容 `result` 读取） |
| `attachments`（仅 `text`） | 客户端已内联进 `content` | 不落库附件 |
| 事件 `usage`（snake_case） | 归一化为 token 计数 | `usage`（camelCase：`inputTokens` 等） |
