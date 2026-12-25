"use server";

import { revalidatePath } from "next/cache";
import { EmailEventProvider } from "@prisma/client";
import { z } from "@/lib/zod";
import { requireSuperAdminMfa } from "@/lib/permissions";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { recordAuditEvent } from "@/lib/audit";
import { emailKeysConfigured } from "@/lib/email/emailKey";
import { removeProviderWebhook, saveProviderWebhook } from "@/lib/core/emailProviderWebhooks";
import type { ActionResult } from "./org";

/*
 * Super admin → Email → Provider webhooks (docs/EMAIL_BOUNCES.md). Each
 * action needs the fresh super-admin step-up (checked first, outside any
 * try, so its redirect is not swallowed), a per-admin rate limit and Zod
 * validation. A secret is write-only: it is encrypted on save, never sent
 * back, and never put in audit metadata (only the provider is).
 */

const RATE_LIMITED = "Too many requests. Try again shortly.";
const NO_KEYS = "Provider webhooks need MFA_ENCRYPTION_KEY on this server.";

const providerSchema = z.nativeEnum(EmailEventProvider);
const saveSchema = z.object({ provider: providerSchema, value: z.string().max(4096) }).strict();
const removeSchema = z.object({ provider: providerSchema }).strict();

/** Turns a provider's webhook on, or replaces its topic, key or secret. */
export async function saveEmailProviderWebhook(input: unknown): Promise<ActionResult> {
  const session = await requireSuperAdminMfa();
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: RATE_LIMITED };
  const parsed = saveSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Choose a provider and enter its value." };
  if (!emailKeysConfigured()) return { ok: false, error: NO_KEYS };
  try {
    const saved = await saveProviderWebhook(parsed.data.provider, parsed.data.value);
    if (!saved.ok) return saved;
    await recordAuditEvent({
      action: "EMAIL_PROVIDER_WEBHOOK_SAVED",
      actorUserId: session.user.id,
      targetType: "EmailProviderWebhook",
      targetId: parsed.data.provider,
      metadata: { provider: parsed.data.provider },
    });
  } catch {
    return { ok: false, error: "Could not save the webhook. Try again." };
  }
  revalidatePath("/super-admin/email");
  return { ok: true };
}

/** Turns a provider's webhook off. */
export async function removeEmailProviderWebhook(input: unknown): Promise<ActionResult> {
  const session = await requireSuperAdminMfa();
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: RATE_LIMITED };
  const parsed = removeSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Choose a provider." };
  try {
    const removed = await removeProviderWebhook(parsed.data.provider);
    if (removed) {
      await recordAuditEvent({
        action: "EMAIL_PROVIDER_WEBHOOK_REMOVED",
        actorUserId: session.user.id,
        targetType: "EmailProviderWebhook",
        targetId: parsed.data.provider,
        metadata: { provider: parsed.data.provider },
      });
    }
  } catch {
    return { ok: false, error: "Could not turn the webhook off. Try again." };
  }
  revalidatePath("/super-admin/email");
  return { ok: true };
}
