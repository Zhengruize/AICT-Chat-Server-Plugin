import type { NormalizedMessage, NormalizedToolRun } from "../types.ts";
import { normalizeClientMessages } from "../upstream/normalize.ts";
import { normalizeToolCallsFromClient, normalizeToolRunsFromClient } from "../upstream/normalize.ts";
import type { Store } from "../store.ts";
import type { ConversationRow } from "../store.ts";

/**
 * 构造发给上游的消息序列：
 * - 以客户端 history 为主（保留 AICT 的裁剪窗口与草稿重试 nudge）；
 * - 对已在服务端完成的规范助手消息，若客户端本地只是失败/部分占位，则用规范内容补全；
 * - 客户端离线错过的已完成轮次也会在这里被规范内容覆盖进上下文。
 */
export function buildUpstreamMessages(
  store: Store,
  conversation: ConversationRow,
  rawMessages: unknown,
  realTurnId: string,
): NormalizedMessage[] {
  const clientMessages = normalizeClientMessages(Array.isArray(rawMessages) ? (rawMessages as never[]) : []);
  let cutoff = -1;
  for (let i = 0; i < clientMessages.length; i++) {
    if (clientMessages[i].role === "user" && clientMessages[i].id === realTurnId) cutoff = i;
  }
  if (cutoff < 0) {
    for (let i = clientMessages.length - 1; i >= 0; i--) {
      if (clientMessages[i].role === "user") {
        cutoff = i;
        break;
      }
    }
  }

  const out: NormalizedMessage[] = [];
  let currentTurnId: string | null = null;
  let assistantIndex = 0;

  for (let i = 0; i < clientMessages.length; i++) {
    const m = clientMessages[i];
    if (m.role === "user") {
      out.push(m);
      currentTurnId = m.id || currentTurnId;
      assistantIndex = 0;
      continue;
    }
    const turnId = currentTurnId || realTurnId;
    const idx = assistantIndex++;
    const isSyntheticRetryMessage = i > cutoff && m.toolCalls.length === 0;
    if (isSyntheticRetryMessage) {
      out.push(m);
      continue;
    }
    const canonical = store.getAssistantRow(conversation.conversation_id, turnId, idx);
    if (!canonical) {
      out.push(m);
      continue;
    }
    const canonCalls = normalizeToolCallsFromClient(JSON.parse(canonical.tool_calls_json || "[]"));
    const canonRunsRaw: unknown[] = (() => {
      try {
        const parsed = JSON.parse(canonical.tool_runs_json || "[]");
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    })();
    const canonRuns: NormalizedToolRun[] = normalizeToolRunsFromClient(canonRunsRaw);
    const preferCanonical =
      canonical.server_generated === 1 &&
      (canonical.content.length >= m.content.length ||
        canonical.process_text.length >= m.processText.length ||
        canonCalls.length >= m.toolCalls.length ||
        canonRuns.length >= m.toolRuns.length);
    if (preferCanonical) {
      out.push({
        id: canonical.message_id,
        role: "assistant",
        content: canonical.content,
        reasoning: canonical.reasoning,
        processText: canonical.process_text,
        toolCalls: canonCalls,
        toolRuns: canonRuns,
      });
    } else {
      out.push(m);
    }
  }
  return out;
}
