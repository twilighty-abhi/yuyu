import { NextResponse } from "next/server";
import { claimFeedbackCertificate } from "@/lib/feedback";
import { checkRateLimitById, getClientIpFromHeaders } from "@/lib/rateLimit";
import { withApiMonitoring } from "@/lib/apiMonitor";
import { refuseCrossSiteJsonMutation } from "@/lib/sameOriginGuard";
import { readBoundedJson } from "@/lib/boundedBody";

/** A claim is a short signed string; anything larger is refused without reading it to the end. */
const MAX_BODY_BYTES = 2048;

/**
 * Claim a certificate from the link e-mailed after feedback sent with only an
 * address (`claimFeedbackCertificate`). The signed claim in the body is the
 * only credential and no cookie is read; like every public JSON route it is
 * still refused from another site (lib/sameOriginGuard.ts).
 */
export const POST = withApiMonitoring("POST /api/feedback/certificate/claim", async (request: Request) => {
  const json = (body: unknown, status: number) => NextResponse.json(body, { status, headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" } });
  const refused = refuseCrossSiteJsonMutation(request);
  if (refused) return refused;
  if (!(await checkRateLimitById("feedback", `ip:${getClientIpFromHeaders(request.headers)}`))) return json({ ok: false, error: "Too many attempts. Try again shortly." }, 429);
  const read = await readBoundedJson(request, MAX_BODY_BYTES);
  if ("tooLarge" in read) return json({ ok: false, error: "Invalid request." }, 400);
  const body = "value" in read ? read.value : null;
  const claim = body && typeof body === "object" && "claim" in body ? (body as { claim: unknown }).claim : null;
  const result = await claimFeedbackCertificate(claim);
  return json(result, result.ok ? 200 : 400);
});
