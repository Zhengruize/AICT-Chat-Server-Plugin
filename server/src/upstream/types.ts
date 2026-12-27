import type {
  NormalizedMessage,
  NormalizedUsage,
  RelayEvent,
  ToolDef,
  UpstreamModelConfig,
} from "../types.ts";

export interface UpstreamTimeouts {
  connectMs: number;
  idleMs: number;
}

export interface UpstreamRequest {
  model: UpstreamModelConfig;
  modelAlias: string;
  systemPrompt: string;
  messages: NormalizedMessage[];
  tools: ToolDef[];
  params?: Record<string, unknown>;
  signal?: AbortSignal;
  timeouts?: UpstreamTimeouts;
}

export interface UpstreamAdapter {
  stream(req: UpstreamRequest, fetchImpl: typeof fetch): AsyncGenerator<RelayEvent>;
}

export class UpstreamHttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "UpstreamHttpError";
    this.status = status;
  }
}

export function mergeParams(
  base: Record<string, unknown>,
  override: Record<string, unknown> | undefined,
  protectedKeys: Set<string>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  if (!override) return out;
  for (const [k, v] of Object.entries(override)) {
    if (protectedKeys.has(k)) continue;
    if (v === undefined || v === null) continue;
    out[k] = v;
  }
  return out;
}

export function extractErrorMessageFromObject(obj: unknown): string | null {
  if (!obj || typeof obj !== "object") return null;
  const o = obj as Record<string, unknown>;
  const err = o.error;
  if (typeof err === "string") return err;
  if (err && typeof err === "object") {
    const eo = err as Record<string, unknown>;
    if (typeof eo.message === "string") return eo.message;
    if (typeof eo.msg === "string") return eo.msg;
    if (typeof eo.type === "string") return eo.type;
  }
  if (typeof o.message === "string") return o.message;
  if (typeof o.detail === "string") return o.detail;
  if (typeof o.msg === "string") return o.msg;
  return null;
}

export function extractErrorMessage(bodyText: string): string | null {
  const trimmed = bodyText.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    const msg = extractErrorMessageFromObject(parsed);
    if (msg && msg.trim()) return msg;
  } catch {
    /* not json */
  }
  return trimmed.slice(0, 400);
}

export function normalizeOpenAiUsage(raw: unknown): NormalizedUsage | null {
  if (!raw || typeof raw !== "object") return null;
  const u = raw as Record<string, unknown>;
  const num = (...keys: string[]): number => {
    for (const k of keys) {
      const v = u[k];
      if (typeof v === "number" && Number.isFinite(v)) return Math.max(0, Math.floor(v));
    }
    return 0;
  };
  const prompt = num("prompt_tokens", "input_tokens", "inputTokens");
  const completion = num("completion_tokens", "output_tokens", "outputTokens");
  const totalRaw = num("total_tokens", "totalTokens");
  const total = totalRaw || prompt + completion;
  const nested = (...paths: Array<Record<string, unknown> | undefined>): number => {
    for (const p of paths) {
      if (p && typeof p.reasoning_tokens === "number") return Math.max(0, Math.floor(p.reasoning_tokens));
    }
    return 0;
  };
  const nestedCached = (...paths: Array<Record<string, unknown> | undefined>): number => {
    for (const p of paths) {
      if (p && typeof p.cached_tokens === "number") return Math.max(0, Math.floor(p.cached_tokens));
    }
    return 0;
  };
  const reasoning =
    num("reasoning_tokens", "reasoningTokens") ||
    nested(
      u.completion_tokens_details as Record<string, unknown> | undefined,
      u.output_tokens_details as Record<string, unknown> | undefined,
    );
  const cached =
    num("cached_tokens", "cachedTokens", "cache_read_input_tokens") ||
    nestedCached(
      u.prompt_tokens_details as Record<string, unknown> | undefined,
      u.input_tokens_details as Record<string, unknown> | undefined,
    );
  if (prompt === 0 && completion === 0 && total === 0) return null;
  return { promptTokens: prompt, completionTokens: completion, totalTokens: total, reasoningTokens: reasoning, cachedTokens: cached };
}

export function toAictUsage(u: NormalizedUsage | null | undefined): Record<string, number> | undefined {
  if (!u) return undefined;
  if (u.promptTokens === 0 && u.completionTokens === 0 && u.totalTokens === 0) return undefined;
  return {
    inputTokens: u.promptTokens,
    outputTokens: u.completionTokens,
    totalTokens: u.totalTokens,
    reasoningTokens: u.reasoningTokens,
    cachedTokens: u.cachedTokens,
  };
}

export function toWireUsage(u: NormalizedUsage): Record<string, number> {
  return {
    prompt_tokens: u.promptTokens,
    completion_tokens: u.completionTokens,
    total_tokens: u.totalTokens,
    reasoning_tokens: u.reasoningTokens,
    cached_tokens: u.cachedTokens,
  };
}

export function safeParseArgs(args: string | undefined): Record<string, unknown> {
  if (!args) return {};
  try {
    const parsed = JSON.parse(args);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    return { value: parsed };
  } catch {
    return {};
  }
}

export function normalizeBaseUrl(url: string): string {
  let u = url.trim().replace(/\/+$/, "");
  for (const suffix of ["/chat/completions", "/responses", "/messages", "/models"]) {
    if (u.endsWith(suffix)) {
      u = u.slice(0, -suffix.length);
      break;
    }
  }
  return u.replace(/\/+$/, "");
}
