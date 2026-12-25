/*
 * What the Notion connect page says after a failed attempt
 * (docs/INTEGRATIONS.md, "Notion"). The OAuth callback redirects with one of
 * these codes, never with Notion's own text.
 */

export const NOTION_CONNECT_ERRORS = {
  denied: "Notion access was not granted, so nothing was connected.",
  signin: "For security, connect Notion from the same sign-in that started it. Sign in again and start again.",
  permission: "Only organisation owners and admins can connect services.",
  unavailable: "Connect with Notion is not set up on this server. Use an internal integration token instead.",
  exchange: "Notion did not complete the sign-in. Try again in a moment.",
  page: "Yuyu can't open that page. In Notion's page picker, choose the page you named (or a page above it), then try again.",
  limit: "Your organisation has connected as many accounts as it can. Disconnect one first.",
  reconnect: "That connection no longer exists. Connect a new account instead.",
} as const;

export type NotionConnectErrorCode = keyof typeof NOTION_CONNECT_ERRORS;

export function notionConnectError(code: unknown): string | null {
  return typeof code === "string" && Object.hasOwn(NOTION_CONNECT_ERRORS, code) ? NOTION_CONNECT_ERRORS[code as NotionConnectErrorCode] : null;
}
