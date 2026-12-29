import "server-only";

import crypto from "crypto";
import { cache } from "react";
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { prisma } from "@/lib/db";
import { isGoogleAuthoritativeEmail } from "@/lib/googleAuth";
import { getGoogleSsoSettings, isNewUserRegistrationEnabled } from "@/lib/instanceSettings";
import { logOpsError } from "@/lib/opsAlerts";
import { recordRateLimitHit, releaseRateLimitHit } from "@/lib/rateLimit";

/*
 * Google sign-in policy shared by the web Auth.js callback and the mobile
 * ID-token exchange: verified email only, never link to an unverified
 * password account, link to a verified password account only when Google is
 * authoritative for the address, and create new accounts only while the
 * instance allows it.
 */

/**
 * Google SSO settings for this request. They are read from the database on
 * every request (never memoised across requests), so a change saved in
 * Super admin -> Settings applies on every replica without a restart; React's
 * `cache` only shares one read between the `auth()` calls of a single render.
 *
 * An unreadable configuration (for example a secret encrypted under another
 * `MFA_ENCRYPTION_KEY`) disables Google sign-in instead of failing every
 * request: Auth.js evaluates this for each `auth()` call, including the
 * session check in the root layout, so a throw here would take the whole
 * site down.
 */
export const loadGoogleSsoSettings = cache(async () => {
  try {
    return await getGoogleSsoSettings();
  } catch (error) {
    logOpsError("[auth] Google sign-in settings could not be loaded; Google sign-in is unavailable", {
      level: "error",
      source: "auth",
      title: "Google sign-in settings could not be loaded",
      error,
    });
    return null;
  }
});

export type GoogleSignInDecision = "allow" | "deny" | "account_creation_disabled";

export async function evaluateGoogleSignIn(params: {
  email: string | null | undefined;
  emailVerified: boolean;
  /** Google hosts this mailbox (`isGoogleAuthoritativeEmail`). */
  emailAuthoritative: boolean;
  providerAccountId: string;
}): Promise<GoogleSignInDecision> {
  if (!params.emailVerified) return "deny";
  const email = params.email?.trim().toLowerCase();
  if (!email) return "deny";
  const existing = await prisma.user.findUnique({
    where: { email },
    select: { passwordHash: true, emailVerified: true, accounts: { where: { provider: "google" }, select: { id: true }, take: 1 } },
  });
  // A pre-registered, unverified password must never survive linking to
  // the real inbox owner's Google identity.
  if (existing?.passwordHash && !existing.emailVerified) return "deny";

  const existingAccount = await prisma.account.findUnique({
    where: { provider_providerAccountId: { provider: "google", providerAccountId: params.providerAccountId } },
    select: { id: true },
  });
  if (existingAccount) return "allow";
  if (existing) {
    // First link of this Google identity to an account that already has a
    // password or another Google identity. A Google account on an address
    // Google does not host proves only that someone once received mail
    // there (the mailbox may have changed hands since), so the existing
    // sign-in method stays the way in.
    if ((existing.passwordHash || existing.accounts.length > 0) && !params.emailAuthoritative) return "deny";
    return "allow";
  }

  // A verified Google identity may create an account only while the
  // instance-wide account-creation policy permits it.
  if (!(await isNewUserRegistrationEnabled())) return "account_creation_disabled";
  return "allow";
}

const GOOGLE_ISSUERS = ["https://accounts.google.com", "accounts.google.com"];
const GOOGLE_JWKS_URL = new URL("https://www.googleapis.com/oauth2/v3/certs");
let googleKeySet: JWTVerifyGetKey | null = null;

function defaultGoogleKeySet() {
  googleKeySet ??= createRemoteJWKSet(GOOGLE_JWKS_URL);
  return googleKeySet;
}

export type GoogleIdentity = {
  sub: string;
  email: string;
  /** Google hosts this mailbox; required before a first link to a password account. */
  emailAuthoritative: boolean;
  name: string | null;
  picture: string | null;
  /** Digest of the token's `jti` (or of the whole token when it has none), for claimGoogleIdToken. Not a secret, never logged. */
  tokenId: string;
};

/** Comma-separated OAuth client ids of the Yuyu mobile apps (Android and iOS). */
export function mobileGoogleClientIds(raw = process.env.GOOGLE_MOBILE_CLIENT_IDS): string[] {
  return (raw ?? "").split(",").map((value) => value.trim()).filter(Boolean);
}

/**
 * Mobile Google sign-in is available when web Google SSO is configured and
 * `GOOGLE_MOBILE_CLIENT_IDS` names the apps. Without that list a token issued
 * for the web client id cannot be tied to one of the apps (`azp`), so the
 * exchange is off rather than open to every client of the web id. The
 * accepted audiences are the web client id plus the listed mobile ids.
 */
export type MobileGoogleConfig = { webClientId: string; mobileClientIds: string[] };

export async function getMobileGoogleConfig(): Promise<MobileGoogleConfig | null> {
  const settings = await loadGoogleSsoSettings();
  if (!settings) return null;
  const mobileClientIds = mobileGoogleClientIds();
  if (mobileClientIds.length === 0) return null;
  return { webClientId: settings.clientId, mobileClientIds };
}

/**
 * Verify a Google ID token's signature (Google JWKS), issuer, expiry and
 * audience, and require a verified email. `aud` must be the web client id or
 * a mobile client id. When the app requested the token for the web client id
 * (the usual Android/iOS "server client id" flow), the authorised party `azp`
 * must be one of the configured mobile client ids, so a token minted for some
 * other client of the web id is refused. With no mobile client ids configured
 * every token is refused. Returns null on any failure.
 */
export async function verifyGoogleIdToken(
  idToken: string,
  config: MobileGoogleConfig,
  keySet: JWTVerifyGetKey = defaultGoogleKeySet(),
): Promise<GoogleIdentity | null> {
  // Fail closed: the `azp` rule below needs the list of mobile client ids.
  if (config.mobileClientIds.length === 0) return null;
  const audiences = Array.from(new Set([config.webClientId, ...config.mobileClientIds].filter(Boolean)));
  if (audiences.length === 0 || idToken.length > 8192) return null;
  try {
    const { payload } = await jwtVerify(idToken, keySet, {
      issuer: GOOGLE_ISSUERS,
      audience: audiences,
      algorithms: ["RS256"],
      requiredClaims: ["sub", "exp", "iat"],
      clockTolerance: 30,
    });
    if (payload.email_verified !== true) return null;
    const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (aud.includes(config.webClientId)) {
      if (typeof payload.azp !== "string" || !config.mobileClientIds.includes(payload.azp)) return null;
    }
    const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
    if (!email || typeof payload.sub !== "string" || !payload.sub) return null;
    const tokenId = typeof payload.jti === "string" && payload.jti
      ? crypto.createHash("sha256").update(`jti:${payload.iss ?? ""}:${payload.jti}`).digest("hex")
      : crypto.createHash("sha256").update(`token:${idToken}`).digest("hex");
    return {
      sub: payload.sub,
      tokenId,
      email,
      emailAuthoritative: isGoogleAuthoritativeEmail({ email, email_verified: payload.email_verified, hd: payload.hd }),
      name: typeof payload.name === "string" ? payload.name.slice(0, 120) : null,
      picture: typeof payload.picture === "string" && payload.picture.startsWith("https://") ? payload.picture.slice(0, 2048) : null,
    };
  } catch {
    return null;
  }
}

/**
 * A verified ID token signs in once. Its id is recorded (lib/rateLimit.ts,
 * `googleIdTokenUse`) for longer than a Google ID token lives, so a token
 * copied from a device, a log or a proxy can't be exchanged for a second
 * session. Fails closed: when nothing can be recorded (production without
 * Redis) the sign-in is refused, like password sign-in. The apps don't send a
 * nonce yet, so this is the replay binding available today. The claim is
 * given back (releaseGoogleIdToken) when the attempt issues no session.
 */
export async function claimGoogleIdToken(identity: Pick<GoogleIdentity, "tokenId">): Promise<boolean> {
  const hit = await recordRateLimitHit("googleIdTokenUse", `token:${identity.tokenId}`);
  if (!hit) return false;
  if (hit.count <= hit.max) return true;
  // A refused replay takes its own count back, so the count only ever says
  // "an attempt holds this token" and releaseGoogleIdToken can free it.
  await releaseGoogleIdToken(identity);
  return false;
}

/**
 * Gives a claim back when the attempt issued no session (refused, failed or
 * threw), so the same token can be presented again; a refused token is
 * refused again, and a token still yields at most one session. Best effort.
 */
export async function releaseGoogleIdToken(identity: Pick<GoogleIdentity, "tokenId">): Promise<void> {
  await releaseRateLimitHit("googleIdTokenUse", `token:${identity.tokenId}`).catch(() => undefined);
}

/**
 * Sign in, link or create the Yuyu user for a verified Google identity with
 * the same outcome as Auth.js (`allowDangerousEmailAccountLinking` scoped to
 * Google, identity-only account rows, email marked verified after sign-in).
 * Call only after `evaluateGoogleSignIn` returned "allow".
 */
export async function completeGoogleSignIn(identity: Omit<GoogleIdentity, "tokenId">): Promise<{ id: string; sessionVersion: number } | null> {
  return prisma.$transaction(async (tx) => {
    const account = await tx.account.findUnique({
      where: { provider_providerAccountId: { provider: "google", providerAccountId: identity.sub } },
      select: { userId: true },
    });
    let userId = account?.userId ?? null;
    if (!userId) {
      const existing = await tx.user.findUnique({
        where: { email: identity.email },
        select: { id: true, passwordHash: true, emailVerified: true, accounts: { where: { provider: "google" }, select: { id: true }, take: 1 } },
      });
      // Recheck at linking time, as the web adapter does: registration can
      // race the policy check.
      if (existing?.passwordHash && !existing.emailVerified) return null;
      // Same rule as evaluateGoogleSignIn, rechecked for the same reason.
      if (existing && (existing.passwordHash || existing.accounts.length > 0) && !identity.emailAuthoritative) return null;
      if (existing) {
        userId = existing.id;
      } else {
        const created = await tx.user.create({
          data: { email: identity.email, name: identity.name, image: identity.picture },
          select: { id: true },
        });
        userId = created.id;
      }
      // Google is used only for identity. Do not retain reusable OAuth tokens.
      await tx.account.create({
        data: { userId, type: "oidc", provider: "google", providerAccountId: identity.sub },
      });
      await tx.auditEvent.create({
        data: {
          action: "GOOGLE_ACCOUNT_LINKED",
          actorUserId: userId,
          targetType: "User",
          targetId: userId,
          metadata: { surface: "mobile" },
        },
      });
    }
    const user = await tx.user.update({
      where: { id: userId },
      data: { emailVerified: new Date() },
      select: { id: true, sessionVersion: true },
    });
    return user;
  });
}
