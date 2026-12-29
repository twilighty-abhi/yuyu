import "server-only";

import { z } from "@/lib/zod";
import { prisma } from "@/lib/db";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import { encryptInstanceConfigSecret } from "@/lib/instanceConfigSecrets";

/*
 * Super admin → Settings → Notion app (docs/INTEGRATIONS.md, "Notion"). The
 * caller (app/actions/notion-app-settings.ts) has already checked the
 * super-admin MFA step-up and the rate limit. The client secret is encrypted
 * with the domain-separated instance key before it is written, and only the
 * client ID goes in the audit log.
 */

// Notion OAuth client IDs are UUIDs; secrets are opaque ("secret_…").
const clientIdSchema = z.string().trim().regex(/^[0-9a-fA-F]{8}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{12}$/);
const clientSecretSchema = z.string().trim().min(20).max(500).regex(/^[A-Za-z0-9_-]+$/);

export const NOTION_APP_INPUT_MAX = 600;

export type NotionAppSaveResult = { ok: true; audit: { clientId: string; secretChanged: boolean } } | { ok: false; error: string };

/** Save the client ID, and the secret when one is given; without a new secret the saved one is kept. */
export async function saveNotionAppSettings(input: { clientId: string; clientSecret?: string }): Promise<NotionAppSaveResult> {
  const clientId = clientIdSchema.safeParse(input.clientId);
  if (!clientId.success) return { ok: false, error: "Enter the OAuth client ID from the Notion integration's settings." };
  const secretText = input.clientSecret?.trim() ?? "";
  if (!secretText) {
    const existing = await prisma.instanceSetting.findUnique({ where: { id: INSTANCE_SETTINGS_ID }, select: { notionClientSecretEncrypted: true } });
    if (!existing?.notionClientSecretEncrypted) return { ok: false, error: "Enter the OAuth client secret too." };
    await prisma.instanceSetting.update({ where: { id: INSTANCE_SETTINGS_ID }, data: { notionClientId: clientId.data.toLowerCase() } });
    return { ok: true, audit: { clientId: clientId.data.toLowerCase(), secretChanged: false } };
  }
  const secret = clientSecretSchema.safeParse(secretText);
  if (!secret.success) return { ok: false, error: "That doesn't look like a Notion OAuth client secret." };
  const data = { notionClientId: clientId.data.toLowerCase(), notionClientSecretEncrypted: encryptInstanceConfigSecret(secret.data, "notionClientSecret") };
  await prisma.instanceSetting.upsert({ where: { id: INSTANCE_SETTINGS_ID }, create: { id: INSTANCE_SETTINGS_ID, ...data }, update: data });
  return { ok: true, audit: { clientId: data.notionClientId, secretChanged: true } };
}

/**
 * Remove the app. Connections made with it keep working until Notion stops
 * accepting their tokens; they cannot be refreshed or revoked from Yuyu, and
 * new ones need an internal integration token.
 */
export async function removeNotionAppSettings(): Promise<void> {
  await prisma.instanceSetting.updateMany({ where: { id: INSTANCE_SETTINGS_ID }, data: { notionClientId: null, notionClientSecretEncrypted: null } });
}
