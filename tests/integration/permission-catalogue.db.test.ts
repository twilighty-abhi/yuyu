import { randomUUID } from "node:crypto";
import { EventPermission, EventPrivacyType, EventStatus, MembershipRole, RsvpStatus } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/*
 * The organisation permission catalogue (lib/permissionCatalogue.ts,
 * docs/PERMISSIONS.md) must give exactly the answers the real server checks
 * give. For every permission there is one probe: a real Server Action, core
 * or route, called as an owner, an admin, a member, a co-organiser holding
 * every grant on another event, and a signed-in outsider. Probes use missing
 * targets or a stale sign-in where they can, so an allowed call changes
 * nothing; each one tells "refused" from "allowed" by the exact answer.
 */

const identity = vi.hoisted(() => ({ id: "" }));
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id } } : null) }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("@/lib/rateLimit", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/rateLimit")>()), checkRateLimitById: async () => true }));
// A stale sign-in: actions that need a fresh one stop right after their permission check.
vi.mock("@/lib/reauth", () => ({ hasRecentAuthentication: async () => false }));
vi.mock("@/lib/outboxWorker", () => ({ startOutboxWorker: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }), headers: async () => new Headers({ host: "events.example.test" }) }));
vi.mock("next/navigation", () => ({
  redirect: (path: string) => {
    throw new Error(`redirect:${path}`);
  },
  notFound: () => {
    throw new Error("not-found");
  },
}));

import { prisma } from "@/lib/db";
import { BUILT_IN_ROLE_PERMISSIONS, ORG_PERMISSIONS, hasOrgPermission, type OrgPermission } from "@/lib/permissionCatalogue";
import { getMembership, requireOrgRole } from "@/lib/permissions";
import { canManageRegistrationsFor } from "@/lib/eventAccess";
import { countBroadcastRecipientsForUser } from "@/lib/core/broadcasts";
import { announceEventToFollowersForUser } from "@/lib/core/followers";
import { updateOrganisation } from "@/app/actions/org";
import { deleteOrganisation, removeMember, updateMemberRole } from "@/app/actions/membership";
import { revokeOrgInvite } from "@/app/actions/org-invites";
import { deleteEvent, publishEvent, uploadEventCoverImage } from "@/app/actions/event";
import { cancelEventCollaboratorInvite } from "@/app/actions/event-collaborators";
import { deleteWebhookEndpoint } from "@/app/actions/webhooks";
import { resetEmailTemplate } from "@/app/actions/email-templates";
import { revokeApiCredential } from "@/app/actions/api-clients";
import { GET as exportAttendees } from "@/app/api/exports/events/[eventId]/attendees/route";
import { GET as exportOrgAnalytics } from "@/app/api/exports/orgs/[orgSlug]/analytics/route";

const suffix = randomUUID().replace(/-/g, "");
const orgSlug = `perm-catalogue-${suffix}`;
let orgId = "";
let eventId = "";
let eventSlug = "";
const userIds: string[] = [];
const actors = new Map<string, string>();

type Result = { ok: boolean; error?: string };

/** `false` when the answer is the refusal, `true` when it is the expected allowed answer; anything else fails. */
function decide(result: Result, refusal: string, allowed: string | "ok"): boolean {
  if (!result.ok && result.error === refusal) return false;
  if (allowed === "ok") expect(result, `allowed answer: ${JSON.stringify(result)}`).toMatchObject({ ok: true });
  else expect(result, `allowed answer: ${JSON.stringify(result)}`).toEqual(expect.objectContaining({ ok: false, error: allowed }));
  return true;
}

async function reachable(run: () => Promise<unknown>): Promise<boolean> {
  try {
    await run();
    return true;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("redirect:")) return false;
    throw error;
  }
}

/** `org.transferOwnership` has no screen yet, so there is nothing to probe. */
const NOT_ENFORCED_YET: readonly OrgPermission[] = ["org.transferOwnership"];

const PROBES: Record<Exclude<OrgPermission, "org.transferOwnership">, (userId: string) => Promise<boolean>> = {
  "org.view": () => reachable(() => requireOrgRole(orgSlug, MembershipRole.MEMBER)),
  "org.settings": async () =>
    decide(await updateOrganisation({ organisationSlug: orgSlug, name: "Permission catalogue", description: "", logoUrl: "" }), "Only organisation admins can edit settings.", "ok"),
  "org.delete": async () =>
    decide(await deleteOrganisation({ organisationSlug: orgSlug }), "Only the organisation owner can delete it.", "For security, sign in again before deleting an organisation."),
  "events.create": async () => {
    const form = new FormData();
    form.set("organisationSlug", orgSlug);
    form.set("file", new File([Uint8Array.of(1, 2, 3)], "cover.png", { type: "image/png" }));
    const result = await uploadEventCoverImage(form);
    if (!result.ok && result.error === "You do not have permission to upload cover images.") return false;
    // Allowed: the upload reaches image validation, which refuses three bytes.
    expect(result.ok).toBe(false);
    return true;
  },
  "events.manage": async () =>
    decide(await deleteEvent({ organisationSlug: orgSlug, eventId: `missing-${suffix}` }), "You do not have permission to delete events.", "Event not found."),
  "events.publish": async () =>
    decide(await publishEvent({ organisationSlug: orgSlug, eventSlug: `missing-${suffix}` }), "Only owners and admins can publish.", "Event not found."),
  "events.collaborators": async () =>
    decide(
      await cancelEventCollaboratorInvite({ organisationSlug: orgSlug, eventId, inviteId: `missing-${suffix}` }),
      "You do not have permission.",
      "Invite not found or already accepted.",
    ),
  "guests.manage": (userId) => canManageRegistrationsFor({ userId, organisationId: orgId, eventId }),
  "guests.email": async (userId) =>
    decide(
      await countBroadcastRecipientsForUser(userId, { organisationSlug: orgSlug, eventId, statuses: [RsvpStatus.CONFIRMED] }),
      "You do not have permission to email attendees.",
      "ok",
    ),
  // The event is a draft, so an allowed call stops at the live check and queues nothing.
  "followers.email": async (userId) =>
    decide(
      await announceEventToFollowersForUser(userId, { organisationSlug: orgSlug, eventId }),
      "You do not have permission to email followers.",
      "Followers can only be told about a live event.",
    ),
  "exports.attendees": async () => {
    const response = await exportAttendees(new Request(`https://events.example.test/api/exports/events/${eventId}/attendees`), { params: Promise.resolve({ eventId }) });
    expect([200, 404]).toContain(response.status);
    await response.body?.cancel();
    return response.status === 200;
  },
  "analytics.view": async () => {
    const response = await exportOrgAnalytics(new Request(`https://events.example.test/api/exports/orgs/${orgSlug}/analytics?range=12m`), { params: Promise.resolve({ orgSlug }) });
    expect([200, 404]).toContain(response.status);
    await response.body?.cancel();
    return response.status === 200;
  },
  "members.invite": async () =>
    decide(await revokeOrgInvite({ organisationSlug: orgSlug, inviteId: `missing-${suffix}` }), "You do not have permission.", "Invite not found."),
  "members.remove": async () =>
    decide(await removeMember({ organisationSlug: orgSlug, targetUserId: `missing-${suffix}` }), "You do not have permission to remove members.", "Member not found."),
  "members.roles": async () =>
    decide(
      await updateMemberRole({ organisationSlug: orgSlug, targetUserId: `missing-${suffix}`, role: MembershipRole.MEMBER }),
      "Only the organisation owner can change roles.",
      "For security, sign in again before changing member roles.",
    ),
  "webhooks.manage": async () =>
    decide(
      await deleteWebhookEndpoint({ organisationSlug: orgSlug, endpointId: `missing-${suffix}` }),
      "Only organisation owners and admins can manage webhooks.",
      "Webhook endpoint not found.",
    ),
  "api.manage": async () =>
    decide(
      await revokeApiCredential({ organisationSlug: orgSlug, apiClientId: `missing-${suffix}`, credentialId: `missing-${suffix}` }),
      "Only the organisation owner can manage API access.",
      "For security, sign in again before changing API access.",
    ),
  "emailTemplates.manage": async () =>
    decide(await resetEmailTemplate({ organisationSlug: orgSlug, kind: "layout" }), "Only organisation owners and admins can change email templates.", "ok"),
};

async function user(name: string, role?: MembershipRole) {
  const created = await prisma.user.create({ data: { email: `${name}-${suffix}@example.test`, name, emailVerified: new Date() } });
  userIds.push(created.id);
  if (role) await prisma.membership.create({ data: { userId: created.id, organisationId: orgId, role } });
  return created.id;
}

function event(slug: string) {
  return prisma.event.create({
    data: {
      organisationId: orgId,
      title: "Catalogue event",
      slug,
      startDateTime: new Date("2035-01-01T10:00:00.000Z"),
      endDateTime: new Date("2035-01-01T12:00:00.000Z"),
      timezone: "UTC",
      status: EventStatus.DRAFT,
      privacyType: EventPrivacyType.PUBLIC,
      page: { create: { isPublished: false } },
    },
  });
}

beforeAll(async () => {
  orgId = (await prisma.organisation.create({ data: { name: "Permission catalogue", slug: orgSlug } })).id;
  eventSlug = `catalogue-event-${suffix}`;
  eventId = (await event(eventSlug)).id;
  const otherEventId = (await event(`catalogue-other-${suffix}`)).id;
  actors.set("owner", await user("owner", MembershipRole.OWNER));
  actors.set("admin", await user("admin", MembershipRole.ADMIN));
  actors.set("member", await user("member", MembershipRole.MEMBER));
  // Every grant, but on another event: a grant never becomes an organisation permission.
  const collaborator = await user("collaborator");
  await prisma.eventCollaborator.create({ data: { eventId: otherEventId, userId: collaborator, permissions: Object.values(EventPermission) } });
  actors.set("co-organiser with every grant elsewhere", collaborator);
  actors.set("outsider", await user("outsider"));
});

afterAll(async () => {
  identity.id = "";
  if (orgId) await prisma.organisation.deleteMany({ where: { id: orgId } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
});

describe("permission catalogue against the real server checks", () => {
  it("has a probe for every enforced permission", () => {
    expect([...Object.keys(PROBES), ...NOT_ENFORCED_YET].sort()).toEqual([...ORG_PERMISSIONS].sort());
  });

  it.each(["owner", "admin", "member", "co-organiser with every grant elsewhere", "outsider"])("gives the %s the catalogue's answers", async (name) => {
    const userId = actors.get(name)!;
    identity.id = userId;
    const membership = await getMembership(userId, orgId);
    if (membership) {
      expect([...BUILT_IN_ROLE_PERMISSIONS[membership.role]].every((permission) => hasOrgPermission(membership, permission))).toBe(true);
    }
    for (const [permission, probe] of Object.entries(PROBES) as Array<[OrgPermission, (userId: string) => Promise<boolean>]>) {
      expect(await probe(userId), `${name}: ${permission}`).toBe(hasOrgPermission(membership, permission));
    }
    // Refused and allowed probes alike leave the organisation and its event in place.
    expect(await prisma.organisation.count({ where: { id: orgId } })).toBe(1);
    expect(await prisma.event.count({ where: { id: eventId } })).toBe(1);
  });
});
