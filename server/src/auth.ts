import crypto from "node:crypto";
import type { RelayConfig } from "./types.ts";

export interface AuthResult {
  owner: string;
  label?: string;
}

function timingSafeEqualString(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) {
    // 仍做一次等长比较，降低长度侧信道差异
    crypto.timingSafeEqual(ba, ba);
    return false;
  }
  return crypto.timingSafeEqual(ba, bb);
}

/** 解析 Authorization: Bearer <token> 并映射到 owner；失败返回 null。 */
export function authenticate(config: RelayConfig, authorizationHeader: string | undefined): AuthResult | null {
  if (!authorizationHeader) return null;
  const match = /^Bearer\s+(.+)$/i.exec(authorizationHeader.trim());
  if (!match) return null;
  const token = match[1].trim();
  if (!token) return null;
  let found: AuthResult | null = null;
  for (const entry of config.tokens) {
    if (timingSafeEqualString(entry.token, token)) {
      found = { owner: entry.owner, label: entry.label };
    }
  }
  return found;
}
