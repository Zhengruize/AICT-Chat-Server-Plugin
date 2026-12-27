export type UpstreamProtocol = "openai-chat" | "openai-responses" | "anthropic";

export interface ServerConfig {
  host: string;
  port: number;
  dbPath: string;
  sseHeartbeatMs: number;
  upstreamConnectTimeoutMs: number;
  upstreamIdleTimeoutMs: number;
  maxBodyBytes: number;
  maxConcurrentTurnsPerOwner: number;
}

export interface TokenConfig {
  token: string;
  owner: string;
  label?: string;
}

export interface UpstreamModelConfig {
  protocol: UpstreamProtocol;
  baseUrl: string;
  apiKey: string;
  model: string;
  headers?: Record<string, string>;
  params?: Record<string, unknown>;
  maxTokens?: number;
}

export interface AliasModelConfig {
  alias: string;
}

export type ModelEntry = UpstreamModelConfig | AliasModelConfig;

export interface RelayConfig {
  server: ServerConfig;
  tokens: TokenConfig[];
  defaultModel: string;
  models: Record<string, ModelEntry>;
}

export interface RawConfig {
  server?: Partial<ServerConfig>;
  tokens?: TokenConfig[];
  defaultModel?: string;
  models?: Record<string, ModelEntry>;
}

export interface ClientToolCall {
  id?: string;
  name?: string;
  arguments?: string;
}

export interface ClientToolRun {
  id?: string;
  name?: string;
  arguments?: string;
  status?: string;
  result?: string;
  resultText?: string;
  error?: string | null;
}

export interface ClientAttachment {
  type?: string;
  name?: string;
  mime?: string;
  path?: string;
  text?: string;
}

export interface ClientMessage {
  id?: string;
  role?: string;
  content?: string;
  reasoning?: string;
  processText?: string;
  toolCalls?: ClientToolCall[];
  toolRuns?: ClientToolRun[];
  attachments?: ClientAttachment[];
  createdAt?: number;
}

export interface ToolDef {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
}

export interface TurnRequestBody {
  version?: number;
  purpose?: "chat" | "title";
  clientId?: string;
  conversationId?: string;
  turnId?: string;
  requestId?: string;
  round?: number;
  model?: string;
  systemPrompt?: string;
  params?: Record<string, unknown>;
  tools?: ToolDef[];
  messages?: ClientMessage[];
  stream?: boolean;
}

export interface NormalizedToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface NormalizedToolRun {
  id: string;
  name: string;
  arguments: string;
  status: string;
  resultText: string;
  error: string | null;
}

export interface NormalizedMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  reasoning: string;
  processText: string;
  toolCalls: NormalizedToolCall[];
  toolRuns: NormalizedToolRun[];
}

export interface NormalizedUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
}

export type RelayEvent =
  | { type: "text"; delta: string }
  | { type: "reasoning"; delta: string }
  | { type: "toolCalls"; calls: NormalizedToolCall[] }
  | { type: "usage"; usage: NormalizedUsage }
  | { type: "done"; finishReason: string }
  | { type: "error"; message: string };

export interface StoredTurnEvent {
  seq: number;
  type: string;
  data: Record<string, unknown>;
  createdAt: number;
}

export interface SyncConversationRequest {
  id: string;
  sinceRevision?: number;
}

export interface SyncPullRequest {
  deviceId?: string;
  conversations?: SyncConversationRequest[];
  limit?: number;
}
