"use server";

import { z } from "@/lib/zod";
import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/db";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import { requireSuperAdminMfa } from "@/lib/permissions";
import { recordAuditEvent } from "@/lib/audit";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { checkLegalBody, LEGAL_BODY_MAX, parseLegalMarkup } from "@/lib/legalMarkup";
import type { LegalPageKey } from "@/lib/legalPages";
import { invalidatePrivacyPolicy } from "@/lib/privacySettings";
import { invalidateTermsPage } from "@/lib/termsSettings";
import type { ActionResult } from "./org";

const pageSchema = z.enum(["privacy", "terms"]);
// The limit is checked again (with a clear message) by checkLegalBody; this
// only stops oversized payloads before any parsing.
const saveSchema = z.object({ page: pageSchema, body: z.string().max(LEGAL_BODY_MAX * 2), keepDate: z.boolean().optional() });
const resetSchema = z.object({ page: pageSchema });

/** The columns to write: the body, and its date unless it is kept. */
function bodyData(page: LegalPageKey, body: string | null, updatedAt: Date | null | undefined) {
  const date = updatedAt === undefined ? {} : page === "privacy" ? { privacyPolicyBodyUpdatedAt: updatedAt } : { termsUpdatedAt: updatedAt };
  return page === "privacy" ? { privacyPolicyBody: body, ...date } : { termsBody: body, ...date };
}

function afterLegalPageChange(page: LegalPageKey) {
  if (page === "privacy") invalidatePrivacyPolicy();
  else invalidateTermsPage();
  revalidatePath(page === "privacy" ? "/privacy" : "/terms");
  revalidatePath("/super-admin/settings/legal");
  revalidatePath("/super-admin/settings");
}

/**
 * Save the operator's own text for /privacy or /terms. Public text in a small
 * Markdown subset (lib/legalMarkup.ts), never HTML; links are limited to
 * http(s), same-site paths, #fragments and mailto. The page's "Last updated"
 * date becomes today unless `keepDate` is set for a minor correction. The
 * audit records the page, the length and the date choice, never the text.
 */
export async function saveLegalPage(input: unknown): Promise<ActionResult> {
  const session = await requireSuperAdminMfa();
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: "Too many requests. Try again shortly." };
  const parsed = saveSchema.safeParse(input);
  if (!parsed.success) {
    const tooLong = parsed.error.issues.some((issue) => issue.path[0] === "body" && issue.code === "too_big");
    return { ok: false, error: tooLong ? `The page text can be at most ${LEGAL_BODY_MAX.toLocaleString("en-GB")} characters.` : "Invalid legal page." };
  }
  const { page, keepDate = false } = parsed.data;
  const checked = checkLegalBody(parsed.data.body);
  if (!checked.ok) return { ok: false, error: checked.error };

  // A minor correction keeps the date, but only of a custom text already saved.
  const existing = keepDate
    ? await prisma.instanceSetting.findUnique({ where: { id: INSTANCE_SETTINGS_ID }, select: { privacyPolicyBody: true, termsBody: true } })
    : null;
  const keepsDate = keepDate && Boolean(page === "privacy" ? existing?.privacyPolicyBody : existing?.termsBody);
  const data = bodyData(page, checked.body, keepsDate ? undefined : new Date());
  await prisma.instanceSetting.upsert({
    where: { id: INSTANCE_SETTINGS_ID },
    create: { id: INSTANCE_SETTINGS_ID, ...data },
    update: data,
  });
  const document = parseLegalMarkup(checked.body);
  await recordAuditEvent({
    action: "LEGAL_PAGE_UPDATED", actorUserId: session.user.id, targetType: "InstanceSetting", targetId: INSTANCE_SETTINGS_ID,
    metadata: { page, length: checked.body.length, sections: document.sections.length, dateChanged: !keepsDate },
  });
  afterLegalPageChange(page);
  return { ok: true };
}

/** Put the built-in text of /privacy or /terms back (and its built-in date). */
export async function resetLegalPage(input: unknown): Promise<ActionResult> {
  const session = await requireSuperAdminMfa();
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: "Too many requests. Try again shortly." };
  const parsed = resetSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Unknown page." };
  const { page } = parsed.data;
  const data = bodyData(page, null, null);
  await prisma.instanceSetting.upsert({
    where: { id: INSTANCE_SETTINGS_ID },
    create: { id: INSTANCE_SETTINGS_ID, ...data },
    update: data,
  });
  await recordAuditEvent({
    action: "LEGAL_PAGE_RESET", actorUserId: session.user.id, targetType: "InstanceSetting", targetId: INSTANCE_SETTINGS_ID,
    metadata: { page },
  });
  afterLegalPageChange(page);
  return { ok: true };
}
