import fs from "node:fs";
import path from "node:path";
import type {
  AliasModelConfig,
  ModelEntry,
  RawConfig,
  RelayConfig,
  ServerConfig,
  UpstreamModelConfig,
  UpstreamProtocol,
} from "./types.ts";

const DEFAULT_SERVER: ServerConfig = {
  host: "0.0.0.0",
  port: 8787,
  dbPath: "./data/relay.db",
  sseHeartbeatMs: 12000,
  upstreamConnectTimeoutMs: 15000,
  upstreamIdleTimeoutMs: 300000,
  maxBodyBytes: 2 * 1024 * 1024,
  maxConcurrentTurnsPerOwner: 3,
};

function expandEnvString(value: string, env: NodeJS.ProcessEnv, missing: Set<string>): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name: string) => {
    const v = env[name];
    if (v === undefined) {
      missing.add(name);
      return "";
    }
    return v;
  });
}

function expandEnvDeep<T>(value: T, env: NodeJS.ProcessEnv, missing: Set<string>): T {
  if (typeof value === "string") return expandEnvString(value, env, missing) as T;
  if (Array.isArray(value)) return value.map((v) => expandEnvDeep(v, env, missing)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = expandEnvDeep(v, env, missing);
    }
    return out as T;
  }
  return value;
}

export function isAliasModel(entry: ModelEntry): entry is AliasModelConfig {
  return typeof (entry as AliasModelConfig).alias === "string" && typeof (entry as unknown as Record<string, unknown>).protocol !== "string";
}

export function loadConfig(configPath: string, env: NodeJS.ProcessEnv = process.env): RelayConfig {
  const abs = path.resolve(configPath);
  if (!fs.existsSync(abs)) throw new Error(`配置文件不存在：${abs}`);
  const rawText = fs.readFileSync(abs, "utf8");
  let raw: RawConfig;
  try {
    raw = JSON.parse(rawText) as RawConfig;
  } catch (e) {
    throw new Error(`配置文件不是合法 JSON：${abs}（${(e as Error).message}）`);
  }
  const missing = new Set<string>();
  const expanded = expandEnvDeep(raw, env, missing);
  if (missing.size > 0) {
    throw new Error(`配置引用了未设置的环境变量：${[...missing].join(", ")}`);
  }
  return normalizeConfig(expanded);
}

export function normalizeConfig(raw: RawConfig): RelayConfig {
  const server: ServerConfig = { ...DEFAULT_SERVER, ...(raw.server ?? {}) };
  if (!Array.isArray(raw.tokens) || raw.tokens.length === 0) {
    throw new Error("配置缺少 tokens（至少一个访问令牌）");
  }
  const seenTokens = new Set<string>();
  const tokens = raw.tokens.map((t, i) => {
    const token = String(t.token ?? "").trim();
    const owner = String(t.owner ?? "").trim();
    if (!token) throw new Error(`tokens[${i}].token 不能为空`);
    if (!owner) throw new Error(`tokens[${i}].owner 不能为空`);
    if (seenTokens.has(token)) throw new Error(`tokens 中存在重复 token（tokens[${i}]）`);
    seenTokens.add(token);
    return { token, owner, label: t.label ? String(t.label) : undefined };
  });
  const models = { ...(raw.models ?? {}) };
  if (Object.keys(models).length === 0) throw new Error("配置缺少 models");
  const defaultModel = String(raw.defaultModel ?? "").trim();
  if (!defaultModel) throw new Error("配置缺少 defaultModel");

  const resolved = resolveAllModels(models, defaultModel);
  return { server, tokens, defaultModel, models };
}

function validateUpstreamModel(alias: string, entry: UpstreamModelConfig): void {
  const proto = entry.protocol;
  const allowed: UpstreamProtocol[] = ["openai-chat", "openai-responses", "anthropic"];
  if (!allowed.includes(proto)) {
    throw new Error(`models.${alias}.protocol 非法：${String(proto)}（可选 ${allowed.join(" / ")}）`);
  }
  if (!entry.baseUrl) throw new Error(`models.${alias}.baseUrl 不能为空`);
  if (!entry.apiKey) throw new Error(`models.${alias}.apiKey 不能为空`);
  if (!entry.model) throw new Error(`models.${alias}.model 不能为空`);
}

function resolveAllModels(models: Record<string, ModelEntry>, defaultModel: string): void {
  const cache = new Map<string, UpstreamModelConfig>();
  const visiting = new Set<string>();
  const resolveOne = (aliasKey: string): UpstreamModelConfig => {
    const cached = cache.get(aliasKey);
    if (cached) return cached;
    if (visiting.has(aliasKey)) throw new Error(`models.${aliasKey} 存在循环 alias`);
    const entry = models[aliasKey];
    if (!entry) throw new Error(`未知模型别名：${aliasKey}`);
    if (isAliasModel(entry)) {
      visiting.add(aliasKey);
      const target = resolveOne(entry.alias);
      visiting.delete(aliasKey);
      cache.set(aliasKey, target);
      return target;
    }
    validateUpstreamModel(aliasKey, entry);
    cache.set(aliasKey, entry);
    return entry;
  };
  if (!models[defaultModel]) {
    throw new Error(`defaultModel「${defaultModel}」不在 models 中`);
  }
  for (const key of Object.keys(models)) resolveOne(key);
}

/** 将请求里的 model（可能是 auto / 别名）解析为实际上游模型配置。 */
export function resolveModel(config: RelayConfig, requestedModel?: string): { alias: string; model: UpstreamModelConfig } {
  const requested = (requestedModel ?? "").trim();
  let alias = requested || "auto";
  if (!config.models[alias]) {
    if (alias === "auto") alias = config.defaultModel;
    else throw new ModelNotFoundError(`未知模型别名：${alias}`);
  }
  let entry = config.models[alias];
  const seen = new Set<string>();
  while (isAliasModel(entry)) {
    if (seen.has(alias)) throw new Error(`models.${alias} 存在循环 alias`);
    seen.add(alias);
    alias = entry.alias;
    entry = config.models[alias];
    if (!entry) throw new Error(`未知模型别名：${alias}`);
  }
  if (isAliasModel(entry)) throw new Error(`models.${alias} 解析失败`);
  return { alias: requested || "auto", model: entry };
}

export class ModelNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelNotFoundError";
  }
}
