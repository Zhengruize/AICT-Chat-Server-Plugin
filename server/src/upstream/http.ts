import { iterateSse, type SseMessage } from "../sse.ts";
import { extractErrorMessage, UpstreamHttpError, type UpstreamRequest } from "./types.ts";

export interface StreamHandle {
  controller: AbortController;
  armIdle: () => void;
  clear: () => void;
  dispose: () => void;
}

/** 建立与外部 signal 联动的 AbortController，并提供连接/空闲超时。 */
export function createAbortScope(req: UpstreamRequest): {
  controller: AbortController;
  onAbort: () => void;
  dispose: () => void;
} {
  const controller = new AbortController();
  const onAbort = () => {
    if (!controller.signal.aborted) controller.abort(new Error("请求已取消"));
  };
  if (req.signal) {
    if (req.signal.aborted) onAbort();
    else req.signal.addEventListener("abort", onAbort, { once: true });
  }
  const dispose = () => {
    if (req.signal) req.signal.removeEventListener("abort", onAbort);
  };
  return { controller, onAbort, dispose };
}

export function abortReasonMessage(controller: AbortController): string {
  const reason = controller.signal.reason;
  if (reason instanceof Error && reason.message) return reason.message;
  if (typeof reason === "string" && reason) return reason;
  return "上游请求已中止";
}

export async function fetchStream(
  req: UpstreamRequest,
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
): Promise<{ resp: Response; scope: ReturnType<typeof createAbortScope>; clear: () => void; armIdle: () => void }> {
  const scope = createAbortScope(req);
  const connectMs = req.timeouts?.connectMs ?? 15000;
  const idleMs = req.timeouts?.idleMs ?? 300000;
  let connectTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
    if (!scope.controller.signal.aborted) scope.controller.abort(new Error("上游连接超时"));
  }, connectMs);
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const clearConnect = () => {
    if (connectTimer) {
      clearTimeout(connectTimer);
      connectTimer = null;
    }
  };
  const clearIdle = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };
  const armIdle = () => {
    clearIdle();
    idleTimer = setTimeout(() => {
      if (!scope.controller.signal.aborted) scope.controller.abort(new Error("上游响应超时"));
    }, idleMs);
  };
  const cleanup = () => {
    clearConnect();
    clearIdle();
    scope.dispose();
  };
  let resp: Response;
  try {
    resp = await fetchImpl(url, { ...init, signal: scope.controller.signal });
  } catch (e) {
    cleanup();
    const msg = abortReasonMessage(scope.controller);
    const err = e as Error;
    if (scope.controller.signal.aborted) throw new UpstreamHttpError(504, msg || "上游请求超时/取消");
    throw new UpstreamHttpError(502, `上游网络请求失败：${err?.message || String(e)}`);
  }
  clearConnect();
  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    cleanup();
    const detail = extractErrorMessage(text) || `HTTP ${resp.status}`;
    throw new UpstreamHttpError(resp.status, `上游返回 HTTP ${resp.status}：${detail}`);
  }
  if (!resp.body) {
    cleanup();
    throw new UpstreamHttpError(502, "上游响应没有响应体");
  }
  armIdle();
  return { resp, scope, clear: cleanup, armIdle };
}

export async function* readSse(resp: Response, armIdle: () => void): AsyncGenerator<SseMessage> {
  if (!resp.body) return;
  yield* iterateSse(resp.body, armIdle);
}

export function authFetchError(e: unknown): string {
  if (e instanceof UpstreamHttpError) return e.message;
  const err = e as Error;
  return err?.message || String(e);
}
