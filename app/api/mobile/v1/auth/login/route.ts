import { z } from "@/lib/zod";
import { verifyPasswordCredentials } from "@/lib/credentialsAuth";
import { mfaLockedMessage } from "@/lib/mfaLockout";
import { issueMobileSession } from "@/lib/mobileAuth";
import { mobileError, mobileOk, readJsonBody } from "@/lib/mobile/http";
import { mobileRoute } from "@/lib/mobile/route";
import { deviceFieldsSchema, sessionDto } from "@/lib/mobile/session";

const INVALID = "Email or password is incorrect.";
const DELETION_PENDING = "This account is scheduled for deletion. Use the Keep my account link in the email we sent to restore it.";
const bodySchema = z.object({
  email: z.string().max(254),
  password: z.string().max(128),
  totp: z.string().max(32).optional(),
  ...deviceFieldsSchema,
}).strict();

export const POST = mobileRoute("POST /api/mobile/v1/auth/login", async (request, _params, { baseUrl }) => {
  const body = await readJsonBody(request, 16 * 1024);
  if ("response" in body) return body.response;
  const parsed = bodySchema.safeParse(body.value);
  if (!parsed.success) return mobileError("INVALID_REQUEST", INVALID);

  // Same verifier as web sign-in (rate limits, dummy bcrypt, verification, MFA).
  // Contract 1.6.0: an app that signed in to this account before sends the
  // `deviceToken` it was given in this header (a header, so a rolled-back
  // server ignores it rather than refusing an unknown body field). It only
  // exempts the attempt from the account-wide limit. Never log it.
  const result = await verifyPasswordCredentials(
    { email: parsed.data.email, password: parsed.data.password, totp: parsed.data.totp },
    { deviceToken: request.headers.get("x-yuyu-device-token") },
  );
  if (!result.ok) {
    if (result.reason === "rate_limited") return mobileError("RATE_LIMITED", "Too many sign-in attempts. Try again shortly.");
    if (result.reason === "mfa_required") return mobileError("MFA_REQUIRED");
    // An existing code, so released apps show the message and honour Retry-After.
    if (result.reason === "mfa_locked") return mobileError("RATE_LIMITED", mfaLockedMessage(result.retryAfterSeconds), { retryAfter: result.retryAfterSeconds });
    if (result.reason === "email_verification_required") return mobileError("EMAIL_VERIFICATION_REQUIRED");
    // An existing code, so released apps show the message (docs/ACCOUNT_DELETION.md).
    if (result.reason === "deletion_pending") return mobileError("INVALID_REQUEST", DELETION_PENDING);
    return mobileError("INVALID_REQUEST", INVALID);
  }

  const issued = await issueMobileSession({
    userId: result.user.id,
    verifiedSessionVersion: result.user.sessionVersion,
    deviceName: parsed.data.deviceName,
    platform: parsed.data.platform,
    method: "password",
  });
  if (!issued) return mobileError("INVALID_REQUEST", INVALID);
  return mobileOk(await sessionDto(issued, result.user.id, baseUrl));
});
