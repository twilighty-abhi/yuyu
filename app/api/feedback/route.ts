import crypto from "crypto";
import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { optionalMobileUser } from "@/lib/mobileAuth";
import { checkRateLimitById, getClientIpFromHeaders } from "@/lib/rateLimit";
import { submitFeedback } from "@/lib/feedback";
import { withApiMonitoring } from "@/lib/apiMonitor";
import { readBoundedJson } from "@/lib/boundedBody";
import { refuseCrossSiteJsonMutation } from "@/lib/sameOriginGuard";

const MAX_FEEDBACK_BODY_BYTES = 128 * 1024;

export const POST = withApiMonitoring("POST /api/feedback", async (request: Request) => {
  const json = (body: unknown, status: number) => NextResponse.json(body, { status, headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" } });
  // Only the feedback page and the mobile apps post here; a request another
  // site started in a visitor's browser is refused (lib/sameOriginGuard.ts).
  const refused = refuseCrossSiteJsonMutation(request);
  if (refused) return refused;
  const allowed = await checkRateLimitById("feedback", `ip:${getClientIpFromHeaders(request.headers)}`);
  if (!allowed) return json({ ok: false, error: "Too many attempts. Try again shortly." }, 429);
  const parsedBody = await readBoundedJson(request, MAX_FEEDBACK_BODY_BYTES);
  if ("tooLarge" in parsedBody) return json({ ok: false, error: "Feedback request is too large." }, 413);
  if ("invalid" in parsedBody) return json({ ok: false, error: "Invalid request." }, 400);
  const body = parsedBody.value;
  const email = typeof body === "object" && body !== null && "email" in body && typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  if (email) {
    const subject = crypto.createHash("sha256").update(email).digest("hex").slice(0, 32);
    if (!(await checkRateLimitById("feedback", `email:${subject}`))) return json({ ok: false, error: "Too many attempts. Try again shortly." }, 429);
  }
  // Who is asking decides whether they may reach the form of an invite-only
  // event and, on a certificate form, whether their own registration gets the
  // certificate at once (website session, else the mobile app's bearer).
  const session = await auth();
  const viewerUserId = session?.user?.id ?? (await optionalMobileUser(request))?.userId ?? null;
  const result = await submitFeedback(body, { viewerUserId });
  return json(result, result.ok ? 200 : 400);
});
