"use server";

import { revalidatePath } from "next/cache";
import { z } from "@/lib/zod";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { canManageEvents, canManageRetention, canRemoveGuestData, getMembership, requireSuperAdminMfa } from "@/lib/permissions";
import { hasRecentAuthentication } from "@/lib/reauth";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { updateEventRetention, updateInstanceRetention, updateOrganisationRetention, type RetentionResult } from "@/lib/core/retention";
import { AUDIT_RETENTION_MONTHS, EARLY_RETENTION_MONTHS, GUEST_RETENTION_MONTHS, INSTANCE_RETENTION_MONTHS } from "@/lib/retention/policy";

/*
 * Retention policies (docs/RETENTION.md). Thin actions over lib/core/retention.ts:
 * each resolves the organisation server-side, checks the permission, rate
 * limits and validates; the core checks the periods and audits.
 * - the organisation's policy: owners (`org.retention`), after a recent sign-in;
 * - one event's shorter period: owners and admins (`events.manage` and
 *   `guests.removeData`, which no custom role holds);
 * - the instance limit and audit log retention: the super-admin, with MFA.
 */

const months = (list: readonly number[]) => z.number().int().refine((value) => list.includes(value), "Choose one of the offered periods.").nullable();
const organisationSlug = z.string().trim().min(1).max(120);

const organisationSchema = z.object({
  organisationSlug,
  guestMonths: months(GUEST_RETENTION_MONTHS),
  answerMonths: months(EARLY_RETENTION_MONTHS),
  feedbackTextMonths: months(EARLY_RETENTION_MONTHS),
}).strict();

const eventSchema = z.object({
  organisationSlug,
  eventId: z.string().trim().min(1).max(64),
  months: months(EARLY_RETENTION_MONTHS),
}).strict();

const instanceSchema = z.object({
  retentionMaxGuestMonths: months(INSTANCE_RETENTION_MONTHS),
  auditLogRetentionMonths: months(AUDIT_RETENTION_MONTHS),
}).strict();

type Access = { error: string } | { userId: string; organisation: { id: string; slug: string }; membership: Awaited<ReturnType<typeof getMembership>> };

async function memberAccess(slug: string): Promise<Access> {
  const session = await auth();
  if (!session?.user?.id) return { error: "You must be signed in." };
  const organisation = await prisma.organisation.findUnique({ where: { slug }, select: { id: true, slug: true } });
  if (!organisation) return { error: "Organisation not found." };
  // A non-member gets the same refusal as a member without the permission.
  const membership = await getMembership(session.user.id, organisation.id);
  if (await isActionRateLimited("action", session.user.id)) return { error: "Too many requests. Try again shortly." };
  return { userId: session.user.id, organisation, membership };
}

/** Organisation → Settings → Retention. Owners only. */
export async function updateOrganisationRetentionAction(input: unknown): Promise<RetentionResult<{ noticesWithdrawn: number }>> {
  const parsed = organisationSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Choose one of the offered periods." };
  const access = await memberAccess(parsed.data.organisationSlug);
  if ("error" in access) return { ok: false, error: access.error };
  if (!canManageRetention(access.membership)) return { ok: false, error: "Only the organisation's owner can change the retention policy." };
  // It decides when guests' details are removed from every event, for good.
  if (!(await hasRecentAuthentication())) return { ok: false, error: "For security, sign in again before changing the retention policy.", reauthRequired: true };
  const { guestMonths, answerMonths, feedbackTextMonths } = parsed.data;
  const result = await updateOrganisationRetention({ organisationId: access.organisation.id, actorUserId: access.userId }, { guestMonths, answerMonths, feedbackTextMonths });
  if (result.ok) {
    revalidatePath(`/dashboard/${access.organisation.slug}/settings`);
    revalidatePath(`/dashboard/${access.organisation.slug}`, "layout");
  }
  return result;
}

/** Event → Settings → Retention: a shorter period for this event, or null to follow the organisation. Owners and admins. */
export async function updateEventRetentionAction(input: unknown): Promise<RetentionResult> {
  const parsed = eventSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Choose one of the offered periods." };
  const access = await memberAccess(parsed.data.organisationSlug);
  if ("error" in access) return { ok: false, error: access.error };
  if (!canManageEvents(access.membership) || !canRemoveGuestData(access.membership)) return { ok: false, error: "Only organisation owners and admins can change an event's retention period." };
  const result = await updateEventRetention({ organisationId: access.organisation.id, actorUserId: access.userId }, parsed.data.eventId, parsed.data.months);
  if (result.ok) revalidatePath(`/dashboard/${access.organisation.slug}/event/${parsed.data.eventId}`);
  return result;
}

/** Super admin → Settings → Retention. */
export async function updateInstanceRetentionAction(input: unknown): Promise<RetentionResult<{ noticesWithdrawn: number }>> {
  const session = await requireSuperAdminMfa();
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: "Too many requests. Try again shortly." };
  const parsed = instanceSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Choose one of the offered periods." };
  const result = await updateInstanceRetention(session.user.id, parsed.data);
  if (result.ok) revalidatePath("/super-admin/settings");
  return result;
}
