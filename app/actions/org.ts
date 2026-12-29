"use server";

import { revalidatePath } from "next/cache";
import { auth } from "@/lib/auth";
import { getMembership, hasOrgPermission } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import {
  createOrganisationSchema,
  slugCandidateSchema,
  updateOrganisationSchema,
} from "@/lib/validators";
import { flattenZodErrors } from "./utils";
import { recordAuditEvent } from "@/lib/audit";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { isOrganisationUploadUrl } from "@/lib/uploadUrl";
import { releaseUploads } from "@/lib/uploadCleanup";
import { isReservedOrganisationSlug } from "@/lib/reservedSlugs";

export type ActionResult<T = void> =
  | { ok: true; data?: T }
  | {
      ok: false;
      error: string;
      fieldErrors?: Record<string, string[]>;
      /** e.g. check-in requires staff override for this RSVP status */
      needsForce?: boolean;
      /** The action needs a fresh sign-in (lib/reauth.ts); the UI offers one. */
      reauthRequired?: boolean;
      /** Machine-readable reason for API clients; e.g. a TEAMS_ONLY event refusing a solo registration. */
      code?: ActionErrorCode;
    };

/**
 * Machine-readable refusal reasons the mobile API passes through as error
 * codes (docs/MOBILE_API.md). The web shows only `error`.
 * - TEAM_REQUIRED: a TEAMS_ONLY event refusing a solo registration.
 * - PASS_REQUIRED: an event in an event group refusing a registration made outside the group (docs/EVENT_GROUPS.md).
 * - TEAM_MEMBER: an individual approve/reject/promote/re-accept on an RSVP that belongs to a team.
 * - TEAM_INCOMPLETE: approving a team below the event's minimum team size.
 * - CAPACITY_FULL: approving or promoting a team with no free unit.
 * - HAS_CHILDREN: cancelling or removing a parent's registration that has children, without confirming the whole family (docs/FEATURES.md).
 * - JUDGING_CLOSED, INCOMPLETE_SCORES, NOT_VISIBLE: judge-side refusals (JudgingRefusalCode in lib/core/judging.ts).
 * - NOT_REGISTERED: a valid event-group pass scanned at an event of its group it isn't registered for.
 * - INSUFFICIENT_SCOPE: a machine API client actor without the scope a core mutation needs (lib/core/actor.ts).
 * - CONFIRMATION_EMAIL_LIMIT: a machine API client asked for more registration emails today than its cap allows.
 * - DRAFT_ONLY: a machine API client tried to make or edit an event that is not a draft; publishing is its own call.
 */
export type ActionErrorCode =
  | "TEAM_REQUIRED"
  | "PASS_REQUIRED"
  | "TEAM_MEMBER"
  | "TEAM_INCOMPLETE"
  | "CAPACITY_FULL"
  | "HAS_CHILDREN"
  | "JUDGING_CLOSED"
  | "INCOMPLETE_SCORES"
  | "NOT_VISIBLE"
  | "NOT_REGISTERED"
  | "INSUFFICIENT_SCOPE"
  | "CONFIRMATION_EMAIL_LIMIT"
  | "DRAFT_ONLY"
  /** Add walk-in: the email already holds a registration for the event (docs/FEATURES.md, "On-the-spot registration"). */
  | "ALREADY_REGISTERED"
  /** Room mode: nothing is open for check-in in the room right now (docs/SESSION_CHECK_IN.md). */
  | "NO_SESSION";

export async function createOrganisation(
  input: unknown,
): Promise<ActionResult<{ slug: string }>> {
  const session = await auth();
  if (!session?.user?.id) {
    return { ok: false, error: "You must be signed in." };
  }
  if (await isActionRateLimited("create", session.user.id)) {
    return {
      ok: false,
      error: "Too many creation attempts. Please try again later.",
    };
  }

  const parsed = createOrganisationSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: "Invalid input.",
      fieldErrors: flattenZodErrors(parsed.error),
    };
  }

  const { name, slug, description, logoUrl } = parsed.data;

  // The same rule the form's availability check applies, enforced here
  // because the action can be called directly (lib/reservedSlugs.ts).
  if (isReservedOrganisationSlug(slug)) {
    return {
      ok: false,
      error: "That organisation URL is reserved. Choose another one.",
      fieldErrors: { slug: ["Reserved"] },
    };
  }

  try {
    const org = await prisma.$transaction(async (tx) => {
      const created = await tx.organisation.create({
        data: {
          name,
          slug,
          description: description ?? "",
          logoUrl: logoUrl || null,
        },
      });
      await tx.membership.create({
        data: {
          userId: session.user.id,
          organisationId: created.id,
          role: "OWNER",
        },
      });
      return created;
    });

    await recordAuditEvent({
      action: "ORGANISATION_CREATED",
      actorUserId: session.user.id,
      organisationId: org.id,
      targetType: "Organisation",
      targetId: org.id,
    });

    revalidatePath("/dashboard");
    revalidatePath(`/${org.slug}`);
    return { ok: true, data: { slug: org.slug } };
  } catch (e: unknown) {
    if (
      typeof e === "object" &&
      e !== null &&
      "code" in e &&
      (e as { code: string }).code === "P2002"
    ) {
      return {
        ok: false,
        error: "That organisation URL is already taken.",
        fieldErrors: { slug: ["Already taken"] },
      };
    }
    console.error("[organisation] creation failed");
    return { ok: false, error: "Could not create organisation." };
  }
}

export async function updateOrganisation(
  input: unknown,
): Promise<ActionResult> {
  const session = await auth();
  if (!session?.user?.id) {
    return { ok: false, error: "You must be signed in." };
  }

  const parsed = updateOrganisationSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: "Invalid input.",
      fieldErrors: flattenZodErrors(parsed.error),
    };
  }

  const { organisationSlug, name, description, logoUrl } = parsed.data;
  const org = await prisma.organisation.findUnique({
    where: { slug: organisationSlug },
    select: { id: true, slug: true, logoUrl: true },
  });
  if (!org) return { ok: false, error: "Organisation not found." };

  const membership = await getMembership(session.user.id, org.id);
  if (!hasOrgPermission(membership, "org.settings")) {
    return { ok: false, error: "You do not have permission to edit the organisation profile." };
  }
  if (
    logoUrl &&
    !isOrganisationUploadUrl(logoUrl, org.id, "organisation-logos")
  ) {
    return { ok: false, error: "Choose an uploaded organisation logo." };
  }

  try {
    await prisma.organisation.update({
      where: { id: org.id },
      data: {
        name,
        description: description ?? "",
        logoUrl: logoUrl || null,
      },
    });
    await releaseUploads([org.logoUrl], [logoUrl || null]);
    await recordAuditEvent({
      action: "ORGANISATION_UPDATED",
      actorUserId: session.user.id,
      organisationId: org.id,
      targetType: "Organisation",
      targetId: org.id,
    });
    revalidatePath(`/dashboard/${org.slug}`);
    revalidatePath(`/dashboard/${org.slug}/members`);
    revalidatePath(`/${org.slug}`);
    return { ok: true };
  } catch {
    console.error("[organisation] update failed");
    return { ok: false, error: "Could not update organisation." };
  }
}

/**
 * The create-organisation form's live address check. Only for signed-in
 * people (the form is behind sign-in) and on the search budget, so it can't
 * be used to list which organisation addresses exist. "Not available" is the
 * answer for every refusal.
 */
export async function checkSlugAvailability(slug: string): Promise<boolean> {
  const session = await auth();
  const userId = session?.user?.id;
  if (!userId) return false;
  if (await isActionRateLimited("search", userId)) return false;
  // Server Action arguments are untrusted: a non-string or a NUL is "not available".
  const candidate = slugCandidateSchema.safeParse(slug);
  if (!candidate.success) return false;
  const sanitized = candidate.data;

  if (!sanitized) {
    return false;
  }

  if (isReservedOrganisationSlug(sanitized)) {
    return false;
  }

  const count = await prisma.organisation.count({
    where: { slug: sanitized },
  });

  return count === 0;
}
