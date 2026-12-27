# AICT 对话中转（客户端插件 + 服务器端）

把 [AICT](https://github.com/Zhengruize/AICT)（v6.0.0+）的对话通过自建中转服务器转发到真正的模型 API：

- **客户端**：一个 AICT JS 插件（`client/`，打包为 `dist/aict-chat-relay.zip`），注册自定义协议与提供商预设，接管模型请求并把服务器的 SSE 事件映射回 AICT。
- **服务器端**：独立中转服务（`server/`），持有真正的上游 API Key，负责把请求转发到 OpenAI Chat / OpenAI Responses / Anthropic，并在服务端维护会话、轮次与流式事件日志。
- **离线同步**：客户端断网、切后台、杀进程甚至点“停止”后，服务器仍把当前轮次跑完并落库；客户端恢复后通过同步接口拉取缺失的助手消息，经 AICT `sessions.update` 幂等合并回本地会话。

规划文档见 [docs/PLAN.md](docs/PLAN.md)，线协议契约见 [docs/PROTOCOL.md](docs/PROTOCOL.md)。

## 目录结构

```text
.
├── client/                      # AICT 客户端插件源码
│   ├── plugin.json              # 插件清单（权限/设置/面板）
│   ├── main.js                  # 协议适配、流式事件映射、同步合并、面板/动作
│   └── ui/index.html            # 面板：状态 / 测试连接 / 立即同步 / 模型列表
├── server/                      # 中转服务器（零第三方依赖，Node >= 24）
│   ├── src/
│   │   ├── index.ts             # 入口
│   │   ├── server.ts            # HTTP 路由与鉴权
│   │   ├── config.ts / auth.ts / db.ts / store.ts / errors.ts / sse.ts
│   │   ├── relay/               # 轮次引擎、事件日志、同步、上下文合并
│   │   ├── upstream/            # openai-chat / anthropic / openai-responses 适配器
│   │   └── routes/compat.ts     # OpenAI 兼容 /chat/completions
│   ├── config.example.json
│   └── test/                    # 服务器自动化测试 + Mock 上游
├── scripts/
│   ├── build-client-zip.sh      # 打包客户端插件
│   ├── test-client.mjs          # 客户端单元测试（Node 模拟 AICT 宿主）
│   └── test-integration.mjs     # 端到端集成测试（客户端插件 + 真实服务器子进程）
├── dist/
│   └── aict-chat-relay.zip      # 已构建的客户端插件包（可直接导入 AICT）
└── docs/
    ├── PLAN.md
    └── PROTOCOL.md
```

## 快速开始

### 1. 启动中转服务器

要求：**Node.js >= 24**（使用内置 TypeScript 类型剥离与 `node:sqlite`，无 npm 依赖；运行时会看到 `ExperimentalWarning`，属正常现象）。

```bash
cd server
cp config.example.json config.json
# 编辑 config.json：设置 tokens、defaultModel、models（上游 baseUrl / apiKey / model）
# 也可用环境变量占位符：${RELAY_TOKEN}、${DEEPSEEK_API_KEY}、${ANTHROPIC_API_KEY}
RELAY_TOKEN="你的客户端令牌" DEEPSEEK_API_KEY="sk-..." node src/index.ts
# 或：RELAY_CONFIG=./config.json npm start
```

默认监听 `0.0.0.0:8787`。健康检查：`GET http://127.0.0.1:8787/health`。

配置要点（见 [server/config.example.json](server/config.example.json)）：

- `tokens`：客户端访问令牌 → owner 映射；客户端请求头 `Authorization: Bearer <token>`。
- `models`：模型别名路由。`auto` 可指向 `defaultModel`；每个模型配置 `protocol`（`openai-chat` / `openai-responses` / `anthropic`）、`baseUrl`、`apiKey`、`model`，可选 `headers`、`params`、`maxTokens`。
- 上游 API Key 只保存在服务器，客户端只持有中转 Token。

> 公网部署请放在 HTTPS 反向代理后；服务器只应暴露可信网络。

### 2. 安装并配置客户端插件

```bash
./scripts/build-client-zip.sh
# 产物：dist/aict-chat-relay.zip（已随仓库提供）
```

1. AICT → 设置 → 插件 → 插件管理 → 导入 `dist/aict-chat-relay.zip`。
2. 启用插件，并在「权限与功能管理」确认授予：`providers`、`network`、`sessions`、`hooks`、`storage`、`ui`（`networkDomains` 为 `*`，因为服务器地址由用户自填）。
3. 打开「提供商」页，编辑插件注册的 **AICT 中转**：
   - **Base URL**：`https://你的服务器:8787/v1`（**必须以 `/v1` 结尾**，自动摘要请求会走 `${Base URL}/chat/completions`）
   - **API Key**：中转 Token（与服务器 `tokens` 中一致；AICT 会加密保存）
   - **模型**：填服务器 `models` 中的别名（如 `auto`、`deepseek-chat`、`claude-sonnet`）
4. 选择该提供商与模型，正常发送消息即可流式对话。

插件自带面板「中转与同步」可查看配置状态、测试连接、查看服务器模型列表、手动同步；输入栏上方还会出现动作按钮「同步中转消息」。

### 3. 离线后同步

- 发送消息后断网/杀 App：服务器的生成任务**不依赖客户端连接**，会继续跑完并落库。
- 恢复后：点输入栏上方「同步中转消息」，或打开插件面板点「立即同步」。插件调用 `POST {baseUrl}/sync/pull` 按会话增量拉取，并用 `userMessageId` 定位助手消息位置，补齐/替换本地失败或部分占位消息，保留本地更完整的其他消息。
- 可选的「答复后尽力自动同步」：受 AICT 限制，`onReply` 在 v6.0.0 仅 `reply` 工作流路径派发；普通文本回复请使用动作/面板同步。

## 架构与关键设计

```text
AICT App（原生聊天 / 上下文 / 本地会话）
   │  beforeRequest 记录 sessionId；自定义协议 buildRequest / onEvent
   ▼
客户端插件 com.aict.chat.relay
   │  POST {baseUrl}/turns  (SSE)
   ▼
中转服务器（node:http + node:sqlite）
   │  幂等 requestId → 后台生成任务（不随客户端断开中止）
   │  事件日志 turn_events + 规范消息/轮次/revision
   ▼
真正上游 API（OpenAI Chat / OpenAI Responses / Anthropic）
```

对 AICT 宿主能力的适配（详见 [docs/PLAN.md](docs/PLAN.md) §2）：

- `buildRequest` 上下文没有 `sessionId`：由 `beforeRequest` + `onUserMessage` 记录，并在 `api.sessions.get` 兜底解析真实用户消息 id（兼容草稿重试产生的合成消息）。
- 标题生成走自定义协议：以 `systemPrompt` 标记识别为 `purpose: "title"`，服务器无状态转发、不落库。
- 自动上下文摘要绕过自定义协议、直接请求 `${BaseUrl}/chat/completions`；「获取模型列表」请求 `${BaseUrl}/models`：服务器实现对应 OpenAI 兼容接口（无状态，不落库）。
- 插件单线程串行：`onEvent` 只做轻量映射；同步网络请求只在动作/面板中执行；活跃会话在同步时跳过，避免与本地流式写入并发。
- `draft → reply` 工作流：服务器识别 `reply` 工具调用并提取其 `content` 作为最终正文；普通文本回复直接落 `content`。
- 客户端断连后服务器继续生成；重复 `requestId` 幂等重放事件日志；服务器重启时未完成请求标记为 `interrupted` 并保留部分内容。

## 主要接口（Base URL 以 `/v1` 结尾）

| 方法与路径 | 说明 |
| --- | --- |
| `POST /v1/turns` | 主中转：请求体见协议文档；响应 `text/event-stream`，事件类型 `text / reasoning / toolCalls / usage / done / error`，带 `seq`；支持 `purpose: "title"` 与 `requestId` 幂等 |
| `POST /v1/sync/pull` | 离线同步：`{conversations:[{id,sinceRevision}], limit}` → 每个会话返回 `revision` 与变化的 turns（含 `userMessage` 与 `assistantMessages`） |
| `POST /v1/chat/completions` | OpenAI 兼容无状态转发（自动摘要等辅助请求），支持流式/非流式 |
| `GET /v1/models` | 返回配置的模型别名列表（OpenAI 格式） |
| `GET /v1/conversations` / `GET /v1/conversations/{id}` | 列出 / 查看服务器规范会话（调试、面板） |
| `DELETE /v1/conversations/{id}` | 删除服务器上的会话数据 |
| `GET /health` 或 `GET /v1/health` | 健康检查（无鉴权） |

除 `/health` 外均需 `Authorization: Bearer <token>`。完整字段与错误格式见 [docs/PROTOCOL.md](docs/PROTOCOL.md)。

## 开发与测试

全部测试通过 Node 24 内置测试运行器执行，无需 `npm install`：

```bash
# 服务器单元/集成测试（含 Mock 上游：断连续跑、幂等、工具轮、启动恢复）
cd server && node --test test/*.test.ts

# 客户端测试（Node vm 模拟 AICT 宿主：协议构建、事件映射、同步合并幂等）
node --test scripts/test-client.mjs

# 端到端测试（客户端插件 + 独立子进程真实服务器 + 本地 Mock 上游 + 离线同步）
node --test scripts/test-integration.mjs
```

## 已知限制

- **附件**：v1 仅支持文本附件（内联为 `<file>`）；图片/PDF/音频/视频等二进制附件会明确报错，请移除附件或切换其它提供商。工具生成的图片（`imagePng`）不随中转链路回传。
- **离线工具轮次**：客户端在工具调用轮次中断时，服务器会停在 `awaiting_client`/`interrupted`，插件无法自动代替用户执行本地工具并续跑；同步只恢复已完成文本答复或部分内容。建议离线场景使用纯文本会话，联网后重试。
- **没有后台自动同步**：AICT 插件没有应用启动/会话打开/后台定时钩子，需通过动作按钮/面板手动触发，或在线 `reply` 工作流答复后尽力补同步。
- **单设备主导**：同一会话建议由单设备主用；多设备并发发消息可能互相覆盖上下文（同步合并仅按消息/轮次对齐）。
- **明文与隐私**：服务器存储规范会话明文并可看到上游请求，自托管请使用 HTTPS、限制访问并定期清理；默认日志不记录正文与 Token。
- **上下文**：客户端发送的是 AICT 预算/摘要/裁剪后的历史；服务器会补齐缺失的已完成助手回复，但暂未实现服务端 token 预算。
- **运行环境**：服务器需要 Node.js >= 24（依赖内置 TypeScript 类型剥离与 `node:sqlite`，目前会打印 ExperimentalWarning）。
- **模型能力**：插件提供商预设默认只注册 `auto` 模型且 `vision/pdf=false`；其他模型别名请在 AICT 提供商页手动添加。
