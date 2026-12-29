import { z } from "@/lib/zod";
import { claimGoogleIdToken, completeGoogleSignIn, releaseGoogleIdToken, evaluateGoogleSignIn, getMobileGoogleConfig, verifyGoogleIdToken } from "@/lib/googleSignIn";
import { checkRateLimitById, getClientIpFromHeaders } from "@/lib/rateLimit";
import { issueMobileSession } from "@/lib/mobileAuth";
import { mobileError, mobileOk, readJsonBody } from "@/lib/mobile/http";
import { mobileRoute } from "@/lib/mobile/route";
import { deviceFieldsSchema, sessionDto } from "@/lib/mobile/session";

const bodySchema = z.object({
  idToken: z.string().min(1).max(8192),
  ...deviceFieldsSchema,
}).strict();

const REJECTED = "Google sign-in could not be completed.";

export const POST = mobileRoute("POST /api/mobile/v1/auth/google", async (request, _params, { baseUrl }) => {
  // The per-address sign-in bucket, as password sign-in applies it in its
  // verifier (proxy.ts also limits this path), before any Google key lookup.
  if (!(await checkRateLimitById("auth", `ip:${getClientIpFromHeaders(request.headers)}`))) return mobileError("RATE_LIMITED", "Too many sign-in attempts. Try again shortly.");
  const body = await readJsonBody(request, 16 * 1024);
  if ("response" in body) return body.response;
  const parsed = bodySchema.safeParse(body.value);
  if (!parsed.success) return mobileError("INVALID_REQUEST");

  const config = await getMobileGoogleConfig();
  if (!config) return mobileError("FORBIDDEN", "Google sign-in is not available on this Yuyu instance.");

  const identity = await verifyGoogleIdToken(parsed.data.idToken, config);
  if (!identity) return mobileError("UNAUTHENTICATED", REJECTED);
  // Each ID token signs in once; a replayed one is refused like a bad token.
  if (!(await claimGoogleIdToken(identity))) return mobileError("UNAUTHENTICATED", REJECTED);

  // From here on the claim is given back on every outcome that issues no
  // session (a refusal, a failed write, an error), so an attempt that
  // failed doesn't use up a token the app may present again. A token still
  // yields at most one session: once one is issued the claim stays.
  let issued: Awaited<ReturnType<typeof issueMobileSession>> = null;
  let userId = "";
  try {
    // Same linking and account-creation policy as web Google sign-in.
    const decision = await evaluateGoogleSignIn({ email: identity.email, emailVerified: true, emailAuthoritative: identity.emailAuthoritative, providerAccountId: identity.sub });
    if (decision === "account_creation_disabled") return mobileError("FORBIDDEN", "New account creation is currently unavailable.");
    if (decision === "deny") return mobileError("FORBIDDEN", REJECTED);

    const user = await completeGoogleSignIn(identity);
    if (!user) return mobileError("FORBIDDEN", REJECTED);
    userId = user.id;
    issued = await issueMobileSession({
      userId: user.id,
      verifiedSessionVersion: user.sessionVersion,
      deviceName: parsed.data.deviceName,
      platform: parsed.data.platform,
      method: "google",
    });
    if (!issued) return mobileError("UNAUTHENTICATED", REJECTED);
  } finally {
    if (!issued) await releaseGoogleIdToken(identity);
  }
  return mobileOk(await sessionDto(issued, userId, baseUrl));
});
