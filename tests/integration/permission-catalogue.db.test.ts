import { randomUUID } from "node:crypto";
import { EventPermission, EventPrivacyType, EventStatus, MembershipRole, RsvpStatus } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/*
 * The organisation permission catalogue (lib/permissionCatalogue.ts,
 * docs/PERMISSIONS.md) must give exactly the answers the real server checks
 * give. For every permission there is one probe: a real Server Action, core
 * or route, called as an owner, an admin, a member, a co-organiser holding
 * every grant on another event, a signed-in outsider, and members holding a
 * custom role (docs/PERMISSIONS.md#custom-roles): one per grantable
 * permission, one with all of them, one with an archived role and one with
 * owner-only ids written straight into the database. Probes use missing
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
import { BUILT_IN_ROLE_PERMISSIONS, GRANTABLE_ORG_PERMISSIONS, ORG_PERMISSIONS, hasOrgPermission, orgPermissionsCoverGrant, orgPermissionsFor, type OrgPermission } from "@/lib/permissionCatalogue";
import { getMembership, requireOrgMembership } from "@/lib/permissions";
import { canManageRegistrationsFor } from "@/lib/eventAccess";
import { countBroadcastRecipientsForUser } from "@/lib/core/broadcasts";
import { announceEventToFollowersForUser } from "@/lib/core/followers";
import { updateOrganisation } from "@/app/actions/org";
import { deleteOrganisation, removeMember, updateMemberRole } from "@/app/actions/membership";
import { revokeOrgInvite } from "@/app/actions/org-invites";
import { createEvent, deleteEvent, publishEvent } from "@/app/actions/event";
import { cancelEventCollaboratorInvite } from "@/app/actions/event-collaborators";
import { deleteWebhookEndpoint } from "@/app/actions/webhooks";
import { resetEmailTemplate } from "@/app/actions/email-templates";
import { revokeApiCredential } from "@/app/actions/api-clients";
import { updateMcpSettingsAction } from "@/app/actions/mcp-settings";
import { requestIntegrationResyncAction } from "@/app/actions/integrations";
import { updateOrganisationRetentionAction } from "@/app/actions/retention";
import { removeGroupPersonalDataAction } from "@/app/actions/event-groups";
import { GET as exportAttendees } from "@/app/api/exports/events/[eventId]/attendees/route";
import { GET as exportAttendeeEmails } from "@/app/api/exports/events/[eventId]/attendee-emails/route";
import { GET as exportOrgAnalytics } from "@/app/api/exports/orgs/[orgSlug]/analytics/route";

const suffix = randomUUID().replace(/-/g, "");
const PUBLISH_REFUSAL = "You do not have permission to publish events.";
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
  "org.view": () => reachable(() => requireOrgMembership(orgSlug)),
  "org.settings": async () =>
    decide(await updateOrganisation({ organisationSlug: orgSlug, name: "Permission catalogue", description: "", logoUrl: "" }), "You do not have permission to edit the organisation profile.", "ok"),
  "org.delete": async () =>
    decide(await deleteOrganisation({ organisationSlug: orgSlug }), "Only the organisation owner can delete it.", "For security, sign in again before deleting an organisation."),
  // With the stale sign-in mocked above, an allowed caller stops at the fresh sign-in check and nothing changes.
  "org.retention": async () =>
    decide(
      await updateOrganisationRetentionAction({ organisationSlug: orgSlug, guestMonths: null, answerMonths: null, feedbackTextMonths: null }),
      "Only the organisation's owner can change the retention policy.",
      "For security, sign in again before changing the retention policy.",
    ),
  // Allowed: the request reaches the cover check, which refuses another organisation's upload, so nothing is created.
  "events.create": async () =>
    decide(
      await createEvent({
        organisationSlug: orgSlug,
        title: "Probe",
        aboutHtml: "<p>Probe</p>",
        startDateTime: "2035-02-01T10:00",
        endDateTime: "2035-02-01T12:00",
        timezone: "UTC",
        isOnline: true,
        location: "https://meet.example.test/probe",
        coverImageUrl: "/api/uploads/organisations/someone-else/event-covers/cover.webp",
      }),
      "You do not have permission to create events.",
      "Choose an uploaded cover image.",
    ),
  "events.manage": async () =>
    decide(await deleteEvent({ organisationSlug: orgSlug, eventId: `missing-${suffix}` }), "You do not have permission to delete events.", "Event not found."),
  "events.publish": async () =>
    decide(await publishEvent({ organisationSlug: orgSlug, eventSlug: `missing-${suffix}` }), PUBLISH_REFUSAL, "Event not found."),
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
  // Both guest downloads (the full CSV and the email list) must give the same answer.
  "exports.attendees": async () => {
    const full = await exportAttendees(new Request(`https://events.example.test/api/exports/events/${eventId}/attendees`), { params: Promise.resolve({ eventId }) });
    const emails = await exportAttendeeEmails(new Request(`https://events.example.test/api/exports/events/${eventId}/attendee-emails`), { params: Promise.resolve({ eventId }) });
    expect([200, 404]).toContain(full.status);
    expect(emails.status, "the email export agrees with the attendee CSV").toBe(full.status);
    await full.body?.cancel();
    await emails.body?.cancel();
    return full.status === 200;
  },
  // Also needs events.manage (every group action does); with the stale sign-in an allowed call stops there.
  "guests.removeData": async (userId) => {
    const answer = await removeGroupPersonalDataAction({ organisationSlug: orgSlug, groupId: `missing-${suffix}` });
    const holdsEventsManage = hasOrgPermission(await getMembership(userId, orgId), "events.manage");
    if (!holdsEventsManage) {
      expect(answer).toEqual({ ok: false, error: "You do not have permission to manage event groups." });
      return false;
    }
    return decide(answer, "You do not have permission to manage event groups.", "For security, sign in again before removing personal details.");
  },
  "analytics.view": async () => {
    const response = await exportOrgAnalytics(new Request(`https://events.example.test/api/exports/orgs/${orgSlug}/analytics?range=12m`), { params: Promise.resolve({ orgSlug }) });
    expect([200, 404]).toContain(response.status);
    await response.body?.cancel();
    return response.status === 200;
  },
  "members.invite": async () =>
    decide(await revokeOrgInvite({ organisationSlug: orgSlug, inviteId: `missing-${suffix}` }), "You do not have permission.", "Invite not found."),
  // With the stale sign-in mocked above, an allowed removal stops at the fresh sign-in check.
  "members.remove": async () =>
    decide(await removeMember({ organisationSlug: orgSlug, targetUserId: `missing-${suffix}` }), "You do not have permission to remove members.", "For security, sign in again before removing members."),
  "members.roles": async () =>
    decide(
      await updateMemberRole({ organisationSlug: orgSlug, targetUserId: `missing-${suffix}`, role: MembershipRole.MEMBER }),
      "Only the organisation owner can change roles.",
      "For security, sign in again before changing member roles.",
    ),
  "webhooks.manage": async () =>
    decide(
      await deleteWebhookEndpoint({ organisationSlug: orgSlug, endpointId: `missing-${suffix}` }),
      "You do not have permission to manage webhooks.",
      "Webhook endpoint not found.",
    ),
  "api.manage": async () =>
    decide(
      await revokeApiCredential({ organisationSlug: orgSlug, apiClientId: `missing-${suffix}`, credentialId: `missing-${suffix}` }),
      "Only the organisation owner can manage API access.",
      "For security, sign in again before changing API access.",
    ),
  // With the stale sign-in mocked above, turning MCP on stops at the fresh sign-in check and changes nothing.
  "mcp.manage": async () =>
    decide(
      await updateMcpSettingsAction({ organisationSlug: orgSlug, enabled: true, toolGroups: ["events"] }),
      "Only the organisation owner can change AI assistant settings.",
      "For security, sign in again before giving AI assistants more access.",
    ),
  "emailTemplates.manage": async () =>
    decide(await resetEmailTemplate({ organisationSlug: orgSlug, kind: "layout" }), "You do not have permission to change email templates.", "ok"),
  "integrations.manage": async () =>
    decide(
      await requestIntegrationResyncAction({ organisationSlug: orgSlug, syncId: `missing-${suffix}` }),
      "Only organisation owners and admins can manage integrations.",
      "Sync not found.",
    ),
};

async function user(name: string, role?: MembershipRole, customRoleId?: string) {
  const created = await prisma.user.create({ data: { email: `${name.replace(/[^a-z0-9]+/gi, "-")}-${suffix}@example.test`, name, emailVerified: new Date() } });
  userIds.push(created.id);
  if (role) await prisma.membership.create({ data: { userId: created.id, organisationId: orgId, role, customRoleId } });
  return created.id;
}

async function customRole(name: string, permissions: string[], archived = false) {
  const created = await prisma.organisationRole.create({ data: { organisationId: orgId, name, permissions, archivedAt: archived ? new Date() : null } });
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
  // Custom roles: each grantable permission alone, all of them, an archived role,
  // and owner-only ids stored directly (which must grant nothing).
  for (const permission of GRANTABLE_ORG_PERMISSIONS) {
    actors.set(`custom role with ${permission}`, await user(`custom ${permission}`, MembershipRole.MEMBER, await customRole(`Only ${permission}`, [permission])));
  }
  actors.set("custom role with every grantable permission", await user("custom all", MembershipRole.MEMBER, await customRole("Everything", [...GRANTABLE_ORG_PERMISSIONS])));
  actors.set("archived custom role", await user("custom archived", MembershipRole.MEMBER, await customRole("Archived", [...GRANTABLE_ORG_PERMISSIONS], true)));
  actors.set("custom role with stored owner-only ids", await user("custom owner-only", MembershipRole.MEMBER, await customRole("Forged", ["members.roles", "api.manage", "org.delete", "events.collaborators", "webhooks.manage", "guests.removeData", "integrations.manage"])));
});

/**
 * What a probe should answer. `events.manage` stands in for every
 * co-organiser grant on every event (ORG_PERMISSIONS_COVERING_GRANT), so the
 * guest-management probe also passes for it.
 */
function expectedAnswer(membership: Awaited<ReturnType<typeof getMembership>>, permission: OrgPermission) {
  if (permission === "guests.manage") return orgPermissionsCoverGrant(orgPermissionsFor(membership), EventPermission.MANAGE_REGISTRATIONS);
  return hasOrgPermission(membership, permission);
}

const CUSTOM_ACTORS = () => [...actors.keys()].filter((name) => name.includes("custom role"));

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

  it("gives custom roles only grantable permissions", async () => {
    for (const name of CUSTOM_ACTORS()) {
      const membership = await getMembership(actors.get(name)!, orgId);
      for (const permission of orgPermissionsFor(membership)) expect(BUILT_IN_ROLE_PERMISSIONS.ADMIN.has(permission), `${name}: ${permission}`).toBe(true);
    }
    expect([...orgPermissionsFor(await getMembership(actors.get("archived custom role")!, orgId))]).toEqual(["org.view"]);
    expect([...orgPermissionsFor(await getMembership(actors.get("custom role with stored owner-only ids")!, orgId))]).toEqual(["org.view"]);
  });

  it.each([
    "owner",
    "admin",
    "member",
    "co-organiser with every grant elsewhere",
    "outsider",
    ...[...GRANTABLE_ORG_PERMISSIONS].map((permission) => `custom role with ${permission}`),
    "custom role with every grantable permission",
    "archived custom role",
    "custom role with stored owner-only ids",
  ])("gives the %s the catalogue's answers", async (name) => {
    const userId = actors.get(name)!;
    identity.id = userId;
    const membership = await getMembership(userId, orgId);
    if (membership) {
      expect([...BUILT_IN_ROLE_PERMISSIONS[membership.role]].every((permission) => hasOrgPermission(membership, permission))).toBe(true);
    }
    for (const [permission, probe] of Object.entries(PROBES) as Array<[OrgPermission, (userId: string) => Promise<boolean>]>) {
      expect(await probe(userId), `${name}: ${permission}`).toBe(expectedAnswer(membership, permission));
    }
    // Refused and allowed probes alike leave the organisation and its event in place.
    expect(await prisma.organisation.count({ where: { id: orgId } })).toBe(1);
    expect(await prisma.event.count({ where: { id: eventId } })).toBe(1);
  });

  it("opens the email export to the event's own registrations grant, not to guests.manage alone", async () => {
    const emailExport = async (userId: string) => {
      identity.id = userId;
      const response = await exportAttendeeEmails(new Request(`https://events.example.test/api/exports/events/${eventId}/attendee-emails`), { params: Promise.resolve({ eventId }) });
      await response.body?.cancel();
      return response.status;
    };
    // guests.manage sees the guest list (and events.manage covers the grant) but neither downloads it.
    expect(await emailExport(actors.get("custom role with guests.manage")!)).toBe(404);
    expect(await emailExport(actors.get("custom role with events.manage")!)).toBe(404);
    const grantee = await user("registrations grantee");
    await prisma.eventCollaborator.create({ data: { eventId, userId: grantee, permissions: [EventPermission.MANAGE_REGISTRATIONS] } });
    expect(await emailExport(grantee)).toBe(200);
  });
});
