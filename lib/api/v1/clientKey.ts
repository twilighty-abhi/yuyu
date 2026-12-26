import crypto from "node:crypto";

/**
 * The rate-limit subject for one machine API client: a digest of its id, so
 * Redis keys never carry the raw identifier. Shared by the route limit
 * (lib/api/v1/handler.ts) and the core mutation limit (lib/core/actor.ts).
 */
export function apiClientRateLimitKey(apiClientId: string): string {
  const subject = crypto.createHash("sha256").update(apiClientId).digest("hex").slice(0, 32);
  return `api-client:${subject}`;
}
