"use server";

import { revalidatePath } from "next/cache";
import { z } from "@/lib/zod";
import { prisma } from "@/lib/db";
import { requireSuperAdminMfa } from "@/lib/permissions";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { recordAuditEvent } from "@/lib/audit";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import { emailKey, emailKeysConfigured } from "@/lib/email/emailKey";
import { lookupAddress } from "@/lib/email/suppressions";
import { addManualSuppression, removeSuppression } from "@/lib/core/emailSuppressions";
import type { ActionResult } from "./org";

/*
 * Super admin → Email: bounce and complaint handling (docs/EMAIL_BOUNCES.md).
 * Every action needs the fresh super-admin step-up (checked first, outside
 * any try, so its redirect is not swallowed), a per-admin rate limit and Zod
 * validation. Addresses are typed in by the super-admin and never listed;
 * audit rows carry the suppression id and reason, never the address or its
 * key.
 */

const RATE_LIMITED = "Too many requests. Try again shortly.";
const NO_KEYS = "Bounce handling needs MFA_ENCRYPTION_KEY on this server.";

const addressSchema = z.object({ address: z.string().trim().email("Enter an email address.").max(320) }).strict();
const suppressionIdSchema = z.object({ id: z.string().min(1).max(64) }).strict();
const basisPoints = z.number().int().min(1, "Enter a rate of at least 0.01%.").max(10_000, "Enter a rate of at most 100%.").nullable();
const thresholdsSchema = z.object({ bounceBasisPoints: basisPoints, complaintBasisPoints: basisPoints }).strict();

export type SuppressionLookupResult = {
  suppressions: Array<{
    id: string;
    reason: "HARD_BOUNCE" | "SOFT_BOUNCE" | "COMPLAINT" | "MANUAL";
    source: "SMTP" | "BOUNCE_MAILBOX" | "PROVIDER_WEBHOOK" | "SUPER_ADMIN";
    organisationName: string | null;
    createdAt: string;
    updatedAt: string;
    expiresAt: string | null;
    active: boolean;
  }>;
  recentSoftBounces: number;
};

/** Looks one typed address up: its suppressions and recent soft bounces. Audited without the address. */
export async function lookupEmailSuppressions(input: unknown): Promise<ActionResult<SuppressionLookupResult>> {
  const session = await requireSuperAdminMfa();
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: RATE_LIMITED };
  const parsed = addressSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Enter an email address." };
  if (!emailKeysConfigured()) return { ok: false, error: NO_KEYS };
  try {
    const result = await lookupAddress(prisma, parsed.data.address);
    await recordAuditEvent({
      action: "EMAIL_SUPPRESSION_LOOKED_UP",
      actorUserId: session.user.id,
      metadata: { found: result.suppressions.length },
    });
    return {
      ok: true,
      data: {
        recentSoftBounces: result.recentSoftBounces,
        suppressions: result.suppressions.map((row) => ({
          id: row.id,
          reason: row.reason,
          source: row.source,
          organisationName: row.organisation?.name ?? null,
          createdAt: row.createdAt.toISOString(),
          updatedAt: row.updatedAt.toISOString(),
          expiresAt: row.expiresAt?.toISOString() ?? null,
          active: row.active,
        })),
      },
    };
  } catch {
    return { ok: false, error: "Could not look the address up. Try again." };
  }
}

/** Removes one suppression, so mail to the address resumes (a bounce removal also forgets its soft bounces). */
export async function removeEmailSuppression(input: unknown): Promise<ActionResult> {
  const session = await requireSuperAdminMfa();
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: RATE_LIMITED };
  const parsed = suppressionIdSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Choose a suppression to remove." };
  try {
    const removed = await removeSuppression(parsed.data.id);
    if (!removed) return { ok: false, error: "That suppression was already removed." };
    await recordAuditEvent({
      action: "EMAIL_SUPPRESSION_REMOVED",
      actorUserId: session.user.id,
      targetType: "EmailSuppression",
      targetId: parsed.data.id,
      metadata: { reason: removed.reason },
    });
  } catch {
    return { ok: false, error: "Could not remove the suppression. Try again." };
  }
  revalidatePath("/super-admin/email");
  return { ok: true };
}

/** Suppresses a typed address by hand (no more non-essential mail on the instance). */
export async function suppressEmailAddress(input: unknown): Promise<ActionResult<{ created: boolean }>> {
  const session = await requireSuperAdminMfa();
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: RATE_LIMITED };
  const parsed = addressSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Enter an email address." };
  if (!emailKeysConfigured()) return { ok: false, error: NO_KEYS };
  try {
    const result = await addManualSuppression(emailKey(parsed.data.address));
    if (result.created) {
      await recordAuditEvent({
        action: "EMAIL_SUPPRESSION_ADDED",
        actorUserId: session.user.id,
        targetType: "EmailSuppression",
        targetId: result.id,
        metadata: { reason: "MANUAL" },
      });
    }
    revalidatePath("/super-admin/email");
    return { ok: true, data: { created: result.created } };
  } catch {
    return { ok: false, error: "Could not suppress the address. Try again." };
  }
}

/** Saves the daily bounce and complaint alert thresholds (basis points; null restores the default). */
export async function saveEmailAlertThresholds(input: unknown): Promise<ActionResult> {
  const session = await requireSuperAdminMfa();
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: RATE_LIMITED };
  const parsed = thresholdsSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Enter each rate as a percentage." };
  const data = { bounceAlertBasisPoints: parsed.data.bounceBasisPoints, complaintAlertBasisPoints: parsed.data.complaintBasisPoints };
  try {
    await prisma.instanceSetting.upsert({ where: { id: INSTANCE_SETTINGS_ID }, create: { id: INSTANCE_SETTINGS_ID, ...data }, update: data });
    await recordAuditEvent({
      action: "EMAIL_ALERT_THRESHOLDS_UPDATED",
      actorUserId: session.user.id,
      targetType: "InstanceSetting",
      targetId: INSTANCE_SETTINGS_ID,
      metadata: data,
    });
  } catch {
    return { ok: false, error: "Could not save the alert thresholds. Try again." };
  }
  revalidatePath("/super-admin/email");
  return { ok: true };
}
