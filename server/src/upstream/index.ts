import type { UpstreamProtocol } from "../types.ts";
import type { UpstreamAdapter } from "./types.ts";
import { openaiChatAdapter } from "./openaiChat.ts";
import { anthropicAdapter } from "./anthropic.ts";
import { openaiResponsesAdapter } from "./openaiResponses.ts";

export function adapterForProtocol(protocol: UpstreamProtocol): UpstreamAdapter {
  switch (protocol) {
    case "openai-chat":
      return openaiChatAdapter;
    case "anthropic":
      return anthropicAdapter;
    case "openai-responses":
      return openaiResponsesAdapter;
    default:
      throw new Error(`不支持的上游协议：${String(protocol)}`);
  }
}
