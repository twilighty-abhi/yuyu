/**
 * Pure helpers for the account Security page. The audit actions listed here
 * are the ones the app actually records for a person's own sign-in security
 * (see app/actions/security.ts, account.ts and password-reset.ts). Only the
 * action name and timestamp are ever shown; audit metadata never leaves the
 * server.
 */
export const SECURITY_ACTIVITY_LABELS = {
  MFA_ENABLED: "Two-step verification turned on",
  MFA_DISABLED: "Two-step verification turned off",
  MFA_CHALLENGE_LOCKED: "Code entry paused after repeated incorrect codes",
  ACCOUNT_PASSWORD_ADDED: "Password added",
  ACCOUNT_PASSWORD_CHANGED: "Password changed",
  ACCOUNT_PASSWORD_RESET: "Password reset by email link",
  SESSIONS_REVOKED: "Signed out everywhere",
  MFA_RECOVERY_CODE_USED: "Recovery code used",
  MFA_RECOVERY_CODES_REGENERATED: "Recovery codes replaced",
  GOOGLE_ACCOUNT_LINKED: "Google sign-in linked",
  ACCOUNT_EMAIL_CHANGE_REQUESTED: "Email change requested",
  ACCOUNT_EMAIL_CHANGED: "Email address changed",
  ACCOUNT_DELETION_CANCELLED: "Account deletion cancelled",
  // Personal calendar feed links (lib/core/calendarFeeds.ts): a link anyone holding it can read.
  CALENDAR_FEED_CREATED: "Calendar feed link made",
  CALENDAR_FEED_REPLACED: "Calendar feed link replaced",
  CALENDAR_FEED_TURNED_OFF: "Calendar feed link turned off",
  // AI assistants connected through OAuth (lib/core/mcpOAuth.ts, docs/MCP.md).
  MCP_CONNECTOR_AUTHORIZED: "AI assistant connected",
  MCP_CONNECTOR_REVOKED: "AI assistant disconnected",
  MCP_CONNECTOR_TOKEN_REUSED: "AI assistant disconnected after a reused sign-in token",
} as const satisfies Record<string, string>;

export type SecurityActivityAction = keyof typeof SECURITY_ACTIVITY_LABELS;

export const SECURITY_ACTIVITY_ACTIONS = Object.keys(SECURITY_ACTIVITY_LABELS) as SecurityActivityAction[];

export const SECURITY_ACTIVITY_LIMIT = 10;

export function securityActivityLabel(action: string): string {
  return Object.hasOwn(SECURITY_ACTIVITY_LABELS, action) ? SECURITY_ACTIVITY_LABELS[action as SecurityActivityAction] : "Security change";
}

const PROVIDER_LABELS: Record<string, string> = { google: "Google" };

/** Display name for an Auth.js OAuth provider id ("google" → "Google"). */
export function signInProviderLabel(provider: string): string {
  const known = PROVIDER_LABELS[provider.toLowerCase()];
  if (known) return known;
  const cleaned = provider.replace(/[-_]+/g, " ").trim();
  return cleaned ? cleaned.charAt(0).toUpperCase() + cleaned.slice(1) : "Single sign-on";
}

/** "14 Oct 2026" in UTC, so the server and browser agree. */
export function formatMemberSince(createdAt: Date): string {
  return new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeZone: "UTC" }).format(createdAt);
}
