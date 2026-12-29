import "server-only";

import { prisma } from "@/lib/db";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import { decryptInstanceConfigSecret } from "@/lib/instanceConfigSecrets";

/*
 * The instance's Notion app (Super admin → Settings → Notion app;
 * docs/INTEGRATIONS.md, "Notion"). Saved in the database only: the client ID
 * in plain text, the client secret encrypted and write-only. With both saved,
 * organisations see **Connect with Notion**; without them they can still
 * connect with an internal integration token of their own.
 */

export const NOTION_CALLBACK_PATH = "/api/integrations/notion/callback";

export type NotionAppStatus = { configured: boolean; clientId: string | null; hasSecret: boolean; secretUnreadable: boolean };

async function loadRow() {
  return prisma.instanceSetting.findUnique({ where: { id: INSTANCE_SETTINGS_ID }, select: { notionClientId: true, notionClientSecretEncrypted: true } });
}

/** The client ID and secret, or null when the app is not set up or its secret cannot be read. */
export async function getNotionApp(): Promise<{ clientId: string; clientSecret: string } | null> {
  const row = await loadRow();
  const clientId = row?.notionClientId?.trim();
  if (!clientId || !row?.notionClientSecretEncrypted) return null;
  try {
    return { clientId, clientSecret: decryptInstanceConfigSecret(row.notionClientSecretEncrypted, "notionClientSecret") };
  } catch {
    console.warn("[integrations] the saved Notion app secret cannot be read with this MFA_ENCRYPTION_KEY");
    return null;
  }
}

/** Secret-free status for the super-admin form. */
export async function getNotionAppStatus(): Promise<NotionAppStatus> {
  const row = await loadRow();
  const clientId = row?.notionClientId?.trim() || null;
  const hasSecret = Boolean(row?.notionClientSecretEncrypted);
  let secretUnreadable = false;
  if (row?.notionClientSecretEncrypted) {
    try {
      decryptInstanceConfigSecret(row.notionClientSecretEncrypted, "notionClientSecret");
    } catch {
      secretUnreadable = true;
    }
  }
  return { configured: Boolean(clientId && hasSecret && !secretUnreadable), clientId, hasSecret, secretUnreadable };
}

/**
 * The OAuth redirect URI to register in the Notion app: this instance's
 * public address (NEXT_PUBLIC_BASE_URL) and the callback path. https only in
 * production; null when no usable address is configured, which also hides
 * **Connect with Notion**.
 */
export function notionRedirectUri(): string | null {
  const raw = process.env.NEXT_PUBLIC_BASE_URL?.trim().replace(/\/+$/, "") ?? "";
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.username || url.password) return null;
    if (url.protocol !== "https:" && !(process.env.NODE_ENV !== "production" && url.protocol === "http:")) return null;
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}${NOTION_CALLBACK_PATH}`;
  } catch {
    return null;
  }
}
