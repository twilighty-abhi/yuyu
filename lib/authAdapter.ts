import "server-only";
import { PrismaAdapter } from "@auth/prisma-adapter";
import { decodeJwt } from "jose";
import type { Adapter } from "next-auth/adapters";
import { recordAuditEvent } from "@/lib/audit";
import { prisma } from "@/lib/db";

const base = PrismaAdapter(prisma);

/**
 * The verified email claim of the Google ID token Auth.js has just validated
 * for this callback. Null when the token is missing, unreadable or unverified.
 */
function verifiedGoogleEmail(idToken: unknown): string | null {
  if (typeof idToken !== "string" || !idToken) return null;
  try {
    const claims = decodeJwt(idToken);
    if (claims.email_verified !== true || typeof claims.email !== "string") return null;
    return claims.email.trim().toLowerCase() || null;
  } catch {
    return null;
  }
}

export const authAdapter: Adapter = {
  ...base,
  async getUserByEmail(email) {
    const user = await prisma.user.findUnique({ where: { email: email.trim().toLowerCase() }, select: { id: true, email: true, name: true, image: true, emailVerified: true, passwordHash: true } });
    // Recheck at the adapter's linking lookup, after the sign-in callback:
    // registration can race the callback's initial lookup.
    if (user?.passwordHash && !user.emailVerified) throw new Error("Account linking requires verified email.");
    if (!user?.email) return null;
    return { id: user.id, email: user.email, name: user.name, image: user.image, emailVerified: user.emailVerified };
  },
  async linkAccount(account): Promise<void> {
    if (account.provider === "google") {
      // When the callback request carries a session cookie, Auth.js links an
      // unlinked identity to that session's user without comparing emails, and
      // it decodes the cookie without the `jwt` callback, so a revoked cookie
      // still counts. Link only the Google identity that owns this account's
      // email; anything else must never become a sign-in method for it.
      const email = verifiedGoogleEmail(account.id_token);
      const user = await prisma.user.findUnique({ where: { id: account.userId }, select: { email: true } });
      if (!email || !user?.email || user.email.trim().toLowerCase() !== email) {
        throw new Error("Google account email does not match this account.");
      }
    }
    // Google is used only for identity. Do not retain reusable OAuth tokens.
    await base.linkAccount!({
      userId: account.userId,
      type: account.type,
      provider: account.provider,
      providerAccountId: account.providerAccountId,
    });
    // Shown in the person's own Security activity; no Google identifiers are stored.
    if (account.provider === "google") {
      await recordAuditEvent({
        action: "GOOGLE_ACCOUNT_LINKED",
        actorUserId: account.userId,
        targetType: "User",
        targetId: account.userId,
        metadata: { surface: "web" },
      });
    }
  },
};
