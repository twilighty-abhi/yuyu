import "server-only";

import NextAuth, { CredentialsSignin } from "next-auth";
import { authAdapter } from "@/lib/authAdapter";
import Google from "next-auth/providers/google";
import Credentials from "next-auth/providers/credentials";
import { prisma } from "@/lib/db";
import { hasVerifiedGoogleEmail, isGoogleAuthoritativeEmail } from "@/lib/googleAuth";
import { verifyPasswordCredentials } from "@/lib/credentialsAuth";
import { evaluateGoogleSignIn, loadGoogleSsoSettings } from "@/lib/googleSignIn";
import { logAuthError } from "@/lib/authLogger";
import { cookies } from "next/headers";
import { SUPER_ADMIN_MFA_COOKIE } from "@/lib/superAdminMfa";
import { endWebSession, isWebSessionLive, startWebSession, WEB_SESSION_IDLE_SECONDS, webSessionCookie } from "@/lib/webSession";
import { knownDeviceCookieName, knownDeviceCookieOptions, knownDeviceCookieValue } from "@/lib/knownDevice";
import { logOpsError } from "@/lib/opsAlerts";
import { isHttpsAuthUrl, LEGACY_SESSION_COOKIE } from "@/lib/sessionCookieName";

/**
 * This code is returned only after the supplied password is valid. It lets the
 * sign-in screen show the second factor as a distinct step without exposing
 * whether an arbitrary email address has MFA enabled.
 */
class MfaRequiredError extends CredentialsSignin {
  code = "mfa_required";
}

/** Only after a valid password: second-factor attempts are paused (lib/mfaLockout.ts). */
class MfaLockedError extends CredentialsSignin {
  code = "mfa_locked";
}

class EmailVerificationRequiredError extends CredentialsSignin {
  code = "email_verification_required";
}

/** Only after a valid password and second factor: the account is scheduled for deletion. */
class AccountDeletionPendingError extends CredentialsSignin {
  code = "account_deletion_pending";
}

/**
 * Decided before the account is looked up, from the client address and the
 * submitted email alone, so it says nothing about the account or the password.
 */
class RateLimitedError extends CredentialsSignin {
  code = "rate_limited";
}

// The config callback runs for every Auth.js request, `auth()` call and
// server-side signIn/signOut, so Google SSO follows the instance settings
// stored in the database at request time (no restart or rebuild). When Google
// is removed the provider disappears and its sign-in/callback routes stop.
export const { handlers, auth, signIn, signOut } = NextAuth(async () => {
  const google = await loadGoogleSsoSettings();
  return {
  adapter: authAdapter,
  // Credentials requires JWT sessions; OAuth accounts are still persisted
  // via the adapter's `linkAccount` hook.
  session: { strategy: "jwt", maxAge: WEB_SESSION_IDLE_SECONDS },
  // Changing the session payload/secret can leave an old encrypted cookie in
  // browsers. A versioned name retires that incompatible token cleanly rather
  // than asking Auth.js to decode it on every request. HTTPS deployments add
  // the `__Host-` prefix (lib/webSession.ts).
  cookies: {
    sessionToken: webSessionCookie(),
  },
  trustHost: true,
  logger: {
    // Expected sign-in outcomes are skipped; see lib/authLogger.ts.
    error: logAuthError,
  },
  pages: {
    signIn: "/login",
    error: "/login",
  },
  providers: [
    ...(google
      ? [
          Google({
            clientId: google.clientId,
            clientSecret: google.clientSecret,
            // Existing password users can use the same verified Google email.
            // This is deliberately scoped to Google, never arbitrary providers.
            allowDangerousEmailAccountLinking: true,
          }),
        ]
      : []),
    Credentials({
      id: "credentials",
      name: "Email and password",
      credentials: {
        email: { label: "Email", type: "email" },
        password: { label: "Password", type: "password" },
      },
      async authorize(raw) {
        // Shared with mobile sign-in (lib/credentialsAuth.ts).
        const result = await verifyPasswordCredentials(raw);
        if (result.ok) return result.user;
        if (result.reason === "rate_limited") throw new RateLimitedError();
        if (result.reason === "email_verification_required") throw new EmailVerificationRequiredError();
        if (result.reason === "mfa_required") throw new MfaRequiredError();
        if (result.reason === "mfa_locked") throw new MfaLockedError();
        if (result.reason === "deletion_pending") throw new AccountDeletionPendingError();
        return null;
      },
    }),
  ],
  callbacks: {
    async signIn({ user, account, profile }) {
      if (account?.provider !== "google") return true;
      const email = user.email?.trim().toLowerCase();
      // Shared with mobile Google sign-in (lib/googleSignIn.ts).
      const decision = await evaluateGoogleSignIn({
        email,
        emailVerified: hasVerifiedGoogleEmail(profile),
        // Judged on the address being linked, with Google's own claims about it.
        emailAuthoritative: isGoogleAuthoritativeEmail({ email, email_verified: profile?.email_verified, hd: profile?.hd }),
        providerAccountId: account.providerAccountId,
      });
      if (decision === "deny") return false;
      // An account waiting to be deleted cannot sign in (docs/ACCOUNT_DELETION.md).
      if (email && (await prisma.user.findUnique({ where: { email }, select: { deleteScheduledAt: true } }))?.deleteScheduledAt) return "/login?error=account_deletion_pending";
      user.email = email;
      // Returning true lets Auth.js create the adapter user after this callback.
      if (decision === "account_creation_disabled") return "/login?error=account_creation_disabled";
      return true;
    },
    async jwt({ token, user }) {
      const userId = user?.id ?? token.sub;
      if (!userId) return null;

      const sessionToken = token as typeof token & { authenticatedAt?: number; sessionVersion?: number; sessionRevoked?: boolean; sessionId?: string };
      if (!user) {
        // Every request after sign-in: the JWT counts only while its sign-in
        // is still recorded server-side at the same session version
        // (lib/webSession.ts). After sign-out, revocation, the fixed end of
        // the session or deletion of the user, and for JWTs issued before
        // sign-ins were recorded, Auth.js clears the cookie and returns a
        // genuinely anonymous session.
        if (sessionToken.sessionRevoked) return null;
        return (await isWebSessionLive(sessionToken.sessionId, userId, sessionToken.sessionVersion)) ? token : null;
      }

      const currentUser = await prisma.user.findUnique({
        where: { id: userId },
        select: { sessionVersion: true, deleteScheduledAt: true },
      });
      // No session for an account waiting to be deleted, whichever way it signed in.
      if (!currentUser || currentUser.deleteScheduledAt) return null;

      // Bind credentials to the version checked with the password. A reset
      // racing token issuance must not mint a fresh session from old proof.
      const verifiedVersion = (user as typeof user & { sessionVersion?: number }).sessionVersion;
      if (verifiedVersion !== undefined && verifiedVersion !== currentUser.sessionVersion) return null;
      token.sub = user.id;
      sessionToken.authenticatedAt = Date.now();
      sessionToken.sessionVersion = currentUser.sessionVersion;
      sessionToken.sessionRevoked = false;
      sessionToken.sessionId = await startWebSession(userId);
      return token;
    },
    session({ session, token }) {
      const sessionToken = token as typeof token & { authenticatedAt?: number; sessionRevoked?: boolean };
      if (session.user && token.sub && !sessionToken.sessionRevoked) session.user.id = token.sub;
      if (sessionToken.sessionRevoked && session.user) session.user.id = "";
      (session as typeof session & { authenticatedAt?: number }).authenticatedAt =
        sessionToken.authenticatedAt;
      return session;
    },
  },
  events: {
    async signIn({ user, account }) {
      if (account?.provider === "google") {
        // Auth.js creates or links the adapter user after callbacks.signIn.
        await prisma.user.update({ where: { id: user.id }, data: { emailVerified: new Date() } });
      }
      // Remember that this browser has signed in to the account, so the
      // account-wide password limit never refuses it (lib/knownDevice.ts).
      if (user.id && user.email) {
        try {
          const jar = await cookies();
          const name = knownDeviceCookieName();
          // Bound to the account's current sessionVersion, so a password
          // change or "sign out everywhere" retires it.
          const current = await prisma.user.findUnique({ where: { id: user.id }, select: { sessionVersion: true } });
          if (current) jar.set(name, knownDeviceCookieValue(jar.get(name)?.value, user.id, user.email, current.sessionVersion), knownDeviceCookieOptions());
          // On HTTPS, drop a session cookie left from before the __Host- prefix.
          if (isHttpsAuthUrl()) {
            for (const { name: stale } of jar.getAll()) {
              if (stale === LEGACY_SESSION_COOKIE || stale.startsWith(`${LEGACY_SESSION_COOKIE}.`)) jar.delete(stale);
            }
          }
        } catch { /* not inside a request */ }
      }
    },
    async signOut(message) {
      // The super-admin step-up proof is bound to the sign-in and dies with
      // it (lib/superAdminMfa.ts). Also remove its cookie from this browser
      // when a response is being written; outside a request there is none.
      try {
        (await cookies()).set(SUPER_ADMIN_MFA_COOKIE, "", { httpOnly: true, sameSite: "strict", secure: process.env.NODE_ENV === "production", path: "/super-admin", maxAge: 0 });
      } catch { /* not inside a request */ }
      // JWT sessions: Auth.js passes the decoded token of the cookie it is
      // about to clear. End that sign-in for every copy of the cookie.
      const token = "token" in message ? (message.token as { sessionId?: unknown } | null) : null;
      // Auth.js clears the cookie even if this throws, so a failure must not
      // pass silently: copies of the cookie would stay valid. Retry once.
      try {
        await endWebSession(token?.sessionId);
      } catch {
        try {
          await endWebSession(token?.sessionId);
        } catch (error) {
          logOpsError("[auth] Could not end a web session at sign-out", { level: "error", source: "auth", title: "Sign-out could not end the web session", error });
        }
      }
    },
  },
  };
});
