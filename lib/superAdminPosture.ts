import "server-only";

import { prisma } from "@/lib/db";

/**
 * Whether the account named by `SUPER_ADMIN_EMAIL` has an authenticator.
 *
 * The super-admin area needs a TOTP step-up, but the first authenticator is
 * enrolled with a sign-in alone. Until it exists, whoever can sign in to that
 * account can enrol their own, so the state is reported to operators.
 */
export type SuperAdminAuthenticatorState = "not-configured" | "no-account" | "missing" | "enrolled";

export async function getSuperAdminAuthenticatorState(): Promise<SuperAdminAuthenticatorState> {
  const configured = process.env.SUPER_ADMIN_EMAIL?.trim();
  if (!configured) return "not-configured";
  // Same case-insensitive match as superAdminEmailFor in lib/permissions.ts.
  const users = await prisma.user.findMany({
    where: { email: { equals: configured, mode: "insensitive" } },
    select: { mfaEnabledAt: true },
    take: 10,
  });
  if (users.length === 0) return "no-account";
  return users.every((user) => user.mfaEnabledAt) ? "enrolled" : "missing";
}

/** Operator-facing text. Never includes the address or any identifier. */
export const SUPER_ADMIN_AUTHENTICATOR_WARNINGS: Partial<Record<SuperAdminAuthenticatorState, string>> = {
  "no-account": "No account exists yet for SUPER_ADMIN_EMAIL. Create it, verify its email, and set up an authenticator in Account > Security.",
  missing: "The SUPER_ADMIN_EMAIL account has no authenticator. Until it sets one up in Account > Security, anyone who can sign in to that account can enrol their own and open the super-admin area.",
};

/**
 * Logged once per production process start. `console.warn` also reaches the
 * operational alerts webhook as a warning (see installOpsAlertForwarding).
 * Posture reporting only: it never blocks or fails start-up.
 */
export async function warnIfSuperAdminHasNoAuthenticator(): Promise<void> {
  if (process.env.NODE_ENV !== "production") return;
  try {
    const warning = SUPER_ADMIN_AUTHENTICATOR_WARNINGS[await getSuperAdminAuthenticatorState()];
    if (warning) console.warn(`[security] ${warning}`);
  } catch {
    // The database may not be reachable yet; the release check reports the same state.
  }
}
