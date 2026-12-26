/*
 * What Settings → Integrations says after a Google Sheets connection attempt
 * (`?google=<code>`, set by lib/core/googleSheetsConnect.ts). Fixed codes and
 * fixed text: nothing from the query string or from Google is ever shown.
 */

export type GoogleConnectNotice = { tone: "success" | "info" | "warning" | "danger"; title: string; body: string; signInAgain?: boolean };

const NOTICES: Record<string, GoogleConnectNotice> = {
  connected: { tone: "success", title: "Google account connected", body: "Choose Add sync to copy an event's registrations to a new spreadsheet." },
  reconnected: { tone: "success", title: "Google account connected again", body: "Its syncs continue on the next pass, within a minute." },
  cancelled: { tone: "info", title: "Google Sheets was not connected", body: "You cancelled on Google's screen. Nothing was saved." },
  expired: { tone: "warning", title: "That took too long", body: "Connecting has to be finished within ten minutes. Start again." },
  failed: { tone: "danger", title: "Google Sheets could not be connected", body: "Start again from this page. If it keeps failing, ask the server's administrator to check the Google client." },
  scope: { tone: "warning", title: "Yuyu needs permission to create spreadsheets", body: "Connect again and leave the Google Drive permission ticked. Yuyu can only open the spreadsheets it creates." },
  reauth: { tone: "warning", title: "Sign in again first", body: "Connecting an account decides where guests' details can be copied, so it needs a sign-in within the last ten minutes.", signInAgain: true },
  unavailable: { tone: "warning", title: "Google Sheets is not available on this server", body: "A super admin has to turn on Google Sheets sync and set up the Google client." },
  limit: { tone: "warning", title: "Too many connected accounts", body: "Disconnect an account before connecting another." },
  "not-found": { tone: "warning", title: "That connection no longer exists", body: "It was disconnected in the meantime. Connect Google Sheets again." },
  denied: { tone: "danger", title: "Google Sheets could not be connected", body: "Only organisation owners and admins can connect accounts." },
};

export function googleConnectNotice(code: unknown): GoogleConnectNotice | null {
  return typeof code === "string" && Object.hasOwn(NOTICES, code) ? NOTICES[code]! : null;
}
