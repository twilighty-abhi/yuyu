import crypto from "node:crypto";
import { withApiMonitoring } from "@/lib/apiMonitor";
import { readBoundedJson } from "@/lib/boundedBody";
import { requestFollowByEmail } from "@/lib/core/followers";
import { mailboxKey } from "@/lib/mailboxKey";
import { checkRateLimitById, getClientIpFromHeaders } from "@/lib/rateLimit";
import { refuseCrossSiteJsonMutation } from "@/lib/sameOriginGuard";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/*
 * A follow request from someone who is not signed in (docs/FOLLOWERS.md):
 * `{ organisationSlug, email, source }`. It never follows anyone by itself:
 * the address is sent a confirmation link (double opt-in), so nobody can
 * make another address follow. Signed-in people follow through Server
 * Actions instead.
 *
 * - The same answer for every valid request, whether the address already
 *   follows, was just sent a link, or is new, so it never reveals who
 *   follows an organisation.
 * - Same-origin JSON only (a cross-site page can't make visitors' browsers
 *   send confirmation emails), at most 4 KB, and rate limited per client
 *   address and per mailbox before any database work.
 */

const MAX_BODY_BYTES = 4_096;
const NO_STORE = { "Cache-Control": "no-store" } as const;

function json(body: Record<string, unknown>, status: number) {
  return Response.json(body, { status, headers: NO_STORE });
}

function mailboxSubject(email: unknown): string | null {
  if (typeof email !== "string" || !email.trim()) return null;
  return crypto.createHash("sha256").update(mailboxKey(email)).digest("hex").slice(0, 32);
}

export const POST = withApiMonitoring("POST /api/follow", async (request: Request) => {
  const refused = refuseCrossSiteJsonMutation(request);
  if (refused) return refused;
  const read = await readBoundedJson(request, MAX_BODY_BYTES);
  if ("tooLarge" in read) return json({ ok: false, error: "Request too large." }, 413);
  if (!("value" in read)) return json({ ok: false, error: "Invalid JSON." }, 400);

  const ip = getClientIpFromHeaders(request.headers);
  const subject = mailboxSubject(read.value && typeof read.value === "object" ? (read.value as { email?: unknown }).email : null);
  const [ipAllowed, mailboxAllowed] = await Promise.all([
    checkRateLimitById("followRequestIp", `ip:${ip}`),
    subject ? checkRateLimitById("followRequestEmail", `mailbox:${subject}`) : Promise.resolve(true),
  ]);
  if (!ipAllowed || !mailboxAllowed) return json({ ok: false, error: "Too many requests. Please try again later." }, 429);

  const result = await requestFollowByEmail(read.value);
  if (!result.ok) return json({ ok: false, error: result.error }, result.error === "Organisation not found." ? 404 : 400);
  return json({ ok: true, status: "confirmation_sent" }, 200);
});
