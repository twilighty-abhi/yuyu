import { randomUUID } from "node:crypto";
import { EventPermission, EventPrivacyType, EventStatus, MembershipRole, Prisma, RegistrationMode, RsvpStatus } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const limits = vi.hoisted(() => ({ limited: false }));
vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/lib/actionRateLimit", () => ({
  isActionRateLimited: async () => limits.limited,
  isUserRateLimited: async () => false,
  chargeUserRateLimit: async () => true,
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));

import { prisma } from "@/lib/db";
import {
  BADGE_PRINT_NO_MATCH_MESSAGE,
  BADGE_PRINT_REGISTRATIONS_CHANGED_MESSAGE,
  BADGE_PRINT_RUN_CLOSED_MESSAGE,
  BADGE_PRINT_RUN_NOT_FOUND_MESSAGE,
  createBadgePrintRunForUser,
  findBadgeCandidates,
  listBadgePrintRuns,
  loadBadgePrintBatchForUser,
  loadBadgePrintTeamOptions,
} from "@/lib/core/badgePrints";
import { BADGE_PRINT_RUN_OPEN_MS, DEFAULT_BADGE_PRINT_FILTER, MAX_BADGES_PER_RUN, type BadgePrintFilter } from "@/lib/badgePrint";

/*
 * Bulk badge printing (docs/FEATURES.md, "Bulk badge printing"): who may
 * print, tenant isolation, the filters and print order against real rows,
 * the run record and its audit row, who may fetch a run's QR values and for
 * how long, reprints, the 5,000 cap, concurrent runs, the CHECKs, and what
 * deleting the printer, a registration or the event does.
 */

const suffix = randomUUID().replace(/-/g, "");
const ids = {
  orgA: "", orgB: "", eventA: "", eventA2: "", eventTeam: "", eventBig: "", eventB: "",
  owner: "", admin: "", member: "", checker: "", editor: "", otherChecker: "", ownerB: "", outsider: "", guestUser: "",
  listA: "", listA2: "", teamOwls: "", teamBees: "", teamOther: "",
};
let orgASlug = "";
let orgBSlug = "";
const userIds: string[] = [];
const rsvp: Record<string, { id: string; checkInToken: string; scanCode: string }> = {};

async function makeEvent(organisationId: string, label: string, extra: Partial<Prisma.EventUncheckedCreateInput> = {}) {
  const event = await prisma.event.create({
    data: {
      organisationId,
      title: `Badge run ${label}`,
      slug: `badge-run-${label}-${suffix}`,
      startDateTime: new Date("2035-01-01T10:00:00.000Z"),
      endDateTime: new Date("2035-01-01T18:00:00.000Z"),
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      page: { create: { isPublished: true } },
      ...extra,
    },
  });
  return event.id;
}

async function makeUser(label: string, membership?: { organisationId: string; role: MembershipRole }) {
  const user = await prisma.user.create({
    data: {
      email: `badge-run-${label}-${suffix}@example.test`,
      name: `Runner ${label}`,
      emailVerified: new Date(),
      ...(membership ? { memberships: { create: membership } } : {}),
    },
  });
  userIds.push(user.id);
  return user.id;
}

async function addRsvp(key: string, eventId: string, data: Partial<Prisma.RSVPUncheckedCreateInput> & { guestName?: string }, minute: number) {
  const created = await prisma.rSVP.create({
    data: {
      eventId,
      attendeeKey: `guest:${key}-${suffix}@example.test`,
      guestEmail: `${key}-${suffix}@example.test`,
      createdAt: new Date(Date.UTC(2034, 11, 1, 9, minute)),
      ...data,
    },
    select: { id: true, checkInToken: true, scanCode: true },
  });
  rsvp[key] = created;
  return created;
}

async function makeTeam(eventId: string, name: string) {
  const team = await prisma.team.create({
    data: { eventId, name, nameKey: name.toLowerCase(), status: RsvpStatus.CONFIRMED, joinToken: `join-${name}-${suffix}`, manageTokenHash: `hash-${name}-${suffix}` },
  });
  return team.id;
}

const filter = (patch: Partial<BadgePrintFilter> = {}): BadgePrintFilter => ({ ...DEFAULT_BADGE_PRINT_FILTER, ...patch });
const start = (actor: string | null, patch: Partial<BadgePrintFilter> = {}, target: Record<string, unknown> = {}) =>
  createBadgePrintRunForUser(actor, { organisationSlug: orgASlug, eventId: ids.eventA, layout: "a4", sort: "lastName", source: { kind: "filter", filter: filter(patch) }, ...target });
const batch = (actor: string | null, runId: string, index: number, target: Record<string, unknown> = {}, now?: Date) =>
  loadBadgePrintBatchForUser(actor, { organisationSlug: orgASlug, eventId: ids.eventA, runId, batch: index, ...target }, now);
const names = async (eventId: string, patch: Partial<BadgePrintFilter>, sort: "lastName" | "firstName" | "team" | "registration" = "lastName") =>
  (await findBadgeCandidates(eventId, filter(patch), sort)).map((row) => row.displayName);

beforeAll(async () => {
  orgASlug = `badge-run-a-${suffix}`;
  orgBSlug = `badge-run-b-${suffix}`;
  ids.orgA = (await prisma.organisation.create({ data: { name: "Runs A", slug: orgASlug } })).id;
  ids.orgB = (await prisma.organisation.create({ data: { name: "Runs B", slug: orgBSlug } })).id;
  ids.owner = await makeUser("owner", { organisationId: ids.orgA, role: MembershipRole.OWNER });
  ids.admin = await makeUser("admin", { organisationId: ids.orgA, role: MembershipRole.ADMIN });
  ids.member = await makeUser("member", { organisationId: ids.orgA, role: MembershipRole.MEMBER });
  ids.checker = await makeUser("checker");
  ids.editor = await makeUser("editor");
  ids.otherChecker = await makeUser("other-checker");
  ids.outsider = await makeUser("outsider");
  ids.guestUser = await makeUser("guest-account");
  await prisma.user.update({ where: { id: ids.guestUser }, data: { name: "Yuki Tanaka" } });
  ids.ownerB = await makeUser("owner-b", { organisationId: ids.orgB, role: MembershipRole.OWNER });
  ids.eventA = await makeEvent(ids.orgA, "a");
  ids.eventA2 = await makeEvent(ids.orgA, "a2");
  ids.eventTeam = await makeEvent(ids.orgA, "team", { registrationMode: RegistrationMode.TEAM, teamMaxSize: 4 });
  ids.eventBig = await makeEvent(ids.orgA, "big");
  ids.eventB = await makeEvent(ids.orgB, "b");
  await prisma.eventCollaborator.create({ data: { eventId: ids.eventA, userId: ids.checker, permissions: [EventPermission.CHECK_IN] } });
  await prisma.eventCollaborator.create({ data: { eventId: ids.eventA, userId: ids.editor, permissions: [EventPermission.EDIT_DETAILS, EventPermission.MANAGE_REGISTRATIONS] } });
  await prisma.eventCollaborator.create({ data: { eventId: ids.eventA2, userId: ids.otherChecker, permissions: [EventPermission.CHECK_IN] } });

  // Event A: a mix of statuses, crew, check-ins and a list.
  await addRsvp("zoe", ids.eventA, { guestName: "Zoë Adams" }, 5);
  await addRsvp("anil", ids.eventA, { guestName: "Anil Kumar", checkedInAt: new Date("2034-12-02T09:00:00.000Z") }, 1);
  await addRsvp("emile", ids.eventA, { guestName: "Émile Zola", isCrew: true }, 3);
  await addRsvp("ben", ids.eventA, { guestName: "Ben Okafor", status: RsvpStatus.WAITLISTED }, 2);
  await addRsvp("pia", ids.eventA, { guestName: "Pia Lund", status: RsvpStatus.PENDING_APPROVAL }, 4);
  await addRsvp("rex", ids.eventA, { guestName: "Rex Rejected", status: RsvpStatus.REJECTED }, 0);
  // An account holder with no guest name: the account's name prints.
  await addRsvp("acct", ids.eventA, { userId: ids.guestUser, attendeeKey: `user:${ids.guestUser}`, guestEmail: null }, 6);
  await prisma.rsvpAnswer.create({
    data: {
      rsvp: { connect: { id: rsvp.zoe.id } },
      valueText: "Robotics",
      field: { create: { form: { create: { eventId: ids.eventA } }, key: "track", label: "Track", type: "TEXT", sortOrder: 0 } },
    },
  });
  ids.listA = (await prisma.checkInList.create({ data: { eventId: ids.eventA, name: "Swag" } })).id;
  ids.listA2 = (await prisma.checkInList.create({ data: { eventId: ids.eventA2, name: "Elsewhere" } })).id;
  await prisma.checkInListRecord.create({ data: { listId: ids.listA, rsvpId: rsvp.zoe.id, source: "online" } });

  // A TEAM event.
  ids.teamOwls = await makeTeam(ids.eventTeam, "Owls");
  ids.teamBees = await makeTeam(ids.eventTeam, "Bees");
  ids.teamOther = await makeTeam(ids.eventA2, "Strays");
  await addRsvp("t1", ids.eventTeam, { guestName: "Cara Owl", teamId: ids.teamOwls }, 1);
  await addRsvp("t2", ids.eventTeam, { guestName: "Abe Bee", teamId: ids.teamBees }, 2);
  await addRsvp("t3", ids.eventTeam, { guestName: "Solo Sam" }, 3);
  await addRsvp("t4", ids.eventTeam, { guestName: "Dee Bee", teamId: ids.teamBees }, 4);

  // Another organisation's registration.
  await addRsvp("other", ids.eventB, { guestName: "Other Org" }, 1);
});

afterAll(async () => {
  await prisma.organisation.deleteMany({ where: { id: { in: [ids.orgA, ids.orgB] } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
});

describe.sequential("bulk badge printing", () => {
  it("refuses people without check-in access, without revealing other organisations' events", async () => {
    for (const actor of [ids.member, ids.editor]) {
      expect(await start(actor)).toEqual({ ok: false, error: "You do not have permission to print badges for this event." });
    }
    for (const actor of [ids.otherChecker, ids.outsider, ids.ownerB]) {
      expect(await start(actor)).toEqual({ ok: false, error: "Event not found." });
    }
    expect(await start(null)).toEqual({ ok: false, error: "You must be signed in." });
    expect(await start(ids.ownerB, {}, { organisationSlug: orgBSlug })).toEqual({ ok: false, error: "Event not found." });
    expect(await start(ids.owner, {}, { eventId: ids.eventB })).toEqual({ ok: false, error: "Event not found." });
    expect(await start(ids.owner, {}, { organisationSlug: `missing-${suffix}` })).toEqual({ ok: false, error: "Event not found." });
    expect(await prisma.badgePrint.count({ where: { eventId: { in: [ids.eventA, ids.eventB] } } })).toBe(0);
    expect(await prisma.auditEvent.count({ where: { action: "BADGES_PRINTED", organisationId: { in: [ids.orgA, ids.orgB] } } })).toBe(0);
  });

  it("refuses malformed input, rate-limited callers and teams or lists of another event", async () => {
    expect(await createBadgePrintRunForUser(ids.owner, { organisationSlug: orgASlug, eventId: ids.eventA, layout: "a4", sort: "lastName", source: { kind: "filter", filter: filter() }, rsvpIds: [rsvp.other.id] }))
      .toEqual({ ok: false, error: "Check the print settings and try again." });
    limits.limited = true;
    try {
      expect(await start(ids.owner)).toEqual({ ok: false, error: "Too many print runs. Try again shortly." });
      expect(await batch(ids.owner, "run", 0)).toEqual({ ok: false, error: "Too many print requests. Try again shortly." });
    } finally {
      limits.limited = false;
    }
    expect(await start(ids.owner, { teamId: ids.teamOther })).toEqual({ ok: false, error: "Choose a team of this event." });
    expect(await start(ids.owner, { list: { id: ids.listA2, state: "in" } })).toEqual({ ok: false, error: "Choose a check-in list of this event." });
    expect(await start(ids.owner, { crew: "crew", checkedIn: "yes" })).toEqual({ ok: false, error: BADGE_PRINT_NO_MATCH_MESSAGE });
    expect(await prisma.badgePrint.count({ where: { eventId: ids.eventA } })).toBe(0);
  });

  it("filters and sorts real registrations, never another event's", async () => {
    expect(await names(ids.eventA, {})).toEqual(["Zoë Adams", "Anil Kumar", "Yuki Tanaka", "Émile Zola"]);
    expect(await names(ids.eventA, {}, "firstName")).toEqual(["Anil Kumar", "Émile Zola", "Yuki Tanaka", "Zoë Adams"]);
    expect(await names(ids.eventA, {}, "registration")).toEqual(["Anil Kumar", "Émile Zola", "Zoë Adams", "Yuki Tanaka"]);
    expect(await names(ids.eventA, { status: "WAITLISTED" })).toEqual(["Ben Okafor"]);
    expect(await names(ids.eventA, { status: "PENDING_APPROVAL" })).toEqual(["Pia Lund"]);
    expect(await names(ids.eventA, { status: "ACTIVE" })).toEqual(["Zoë Adams", "Anil Kumar", "Pia Lund", "Ben Okafor", "Yuki Tanaka", "Émile Zola"]);
    expect(await names(ids.eventA, { crew: "crew" })).toEqual(["Émile Zola"]);
    expect(await names(ids.eventA, { crew: "guests" })).toEqual(["Zoë Adams", "Anil Kumar", "Yuki Tanaka"]);
    expect(await names(ids.eventA, { checkedIn: "yes" })).toEqual(["Anil Kumar"]);
    expect(await names(ids.eventA, { checkedIn: "no" })).toEqual(["Zoë Adams", "Yuki Tanaka", "Émile Zola"]);
    expect(await names(ids.eventA, { list: { id: ids.listA, state: "in" } })).toEqual(["Zoë Adams"]);
    expect(await names(ids.eventA, { list: { id: ids.listA, state: "out" } })).toEqual(["Anil Kumar", "Yuki Tanaka", "Émile Zola"]);
    // Another event's list or team matches no one (the run refuses it outright).
    expect(await names(ids.eventA, { list: { id: ids.listA2, state: "in" } })).toEqual([]);
    expect(await names(ids.eventA, { teamId: ids.teamOther })).toEqual([]);
    expect(await names(ids.eventTeam, {}, "team")).toEqual(["Abe Bee", "Dee Bee", "Cara Owl", "Solo Sam"]);
    expect(await names(ids.eventTeam, { teamId: ids.teamBees })).toEqual(["Abe Bee", "Dee Bee"]);
    const rows = await findBadgeCandidates(ids.eventA, filter(), "lastName");
    expect(Object.keys(rows[0]).sort()).toEqual(["checkedIn", "displayName", "isCrew", "lastPrintedAt", "registeredAt", "rsvpId", "status", "teamName", "timesPrinted"]);
  });

  it("keeps a team beyond the Team filter's options selected, and drops another event's team", async () => {
    // Options are the first teams by name ("Bees"); "Owls" lies beyond a cap of one.
    expect(await loadBadgePrintTeamOptions(ids.eventTeam, ids.teamOwls, 1)).toEqual({
      teams: [{ id: ids.teamBees, name: "Bees" }, { id: ids.teamOwls, name: "Owls" }],
      selectedTeamId: ids.teamOwls,
    });
    expect(await loadBadgePrintTeamOptions(ids.eventTeam, ids.teamBees, 1)).toEqual({ teams: [{ id: ids.teamBees, name: "Bees" }], selectedTeamId: ids.teamBees });
    expect(await loadBadgePrintTeamOptions(ids.eventTeam, ids.teamOther, 1)).toEqual({ teams: [{ id: ids.teamBees, name: "Bees" }], selectedTeamId: null });
    expect(await loadBadgePrintTeamOptions(ids.eventTeam, null)).toEqual({
      teams: [{ id: ids.teamBees, name: "Bees" }, { id: ids.teamOwls, name: "Owls" }],
      selectedTeamId: null,
    });
  });

  it("starts cleanly when registrations are deleted while the run starts", async () => {
    const eventId = await makeEvent(ids.orgA, "race");
    await addRsvp("race1", eventId, { guestName: "Ada Race" }, 1);
    await addRsvp("race2", eventId, { guestName: "Bo Race" }, 2);
    await addRsvp("race3", eventId, { guestName: "Cy Race" }, 3);
    const startRace = () =>
      createBadgePrintRunForUser(ids.owner, { organisationSlug: orgASlug, eventId, layout: "a4", sort: "lastName", source: { kind: "filter", filter: filter() } });
    const original = prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;

    // Deleted after the people were chosen, before the run is recorded: left out, order kept.
    const spy = vi.spyOn(prisma, "$transaction").mockImplementationOnce((async (...args: unknown[]) => {
      await prisma.rSVP.delete({ where: { id: rsvp.race2.id } });
      return original(...args);
    }) as never);
    try {
      const result = await startRace();
      expect(result).toMatchObject({ ok: true, data: { badgeCount: 2, matched: 2 } });
      if (!result.ok) return;
      const items = await prisma.badgePrintItem.findMany({ where: { badgePrintId: result.data.runId }, orderBy: { position: "asc" } });
      expect(items.map((item) => item.rsvpId)).toEqual([rsvp.race1.id, rsvp.race3.id]);

      // Everyone deleted meanwhile: a clear refusal, and no run recorded.
      spy.mockImplementationOnce((async (...args: unknown[]) => {
        await prisma.rSVP.deleteMany({ where: { id: { in: [rsvp.race1.id, rsvp.race3.id] } } });
        return original(...args);
      }) as never);
      expect(await startRace()).toEqual({ ok: false, error: BADGE_PRINT_REGISTRATIONS_CHANGED_MESSAGE });

      // A deletion inside the transaction's window (P2003) or a timeout (P2028) fails cleanly too.
      await addRsvp("race5", eventId, { guestName: "Ed Race" }, 5);
      for (const code of ["P2003", "P2028"]) {
        spy.mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError("conflict", { code, clientVersion: "test" }));
        expect(await startRace()).toEqual({ ok: false, error: BADGE_PRINT_REGISTRATIONS_CHANGED_MESSAGE });
      }
      spy.mockRejectedValueOnce(new Error("database down"));
      await expect(startRace()).rejects.toThrow("database down");
      expect(await prisma.badgePrint.count({ where: { eventId } })).toBe(1);
    } finally {
      spy.mockRestore();
      await prisma.event.delete({ where: { id: eventId } });
    }
  });

  let runId = "";

  it("records a run in print order and audits it without names, emails or QR values", async () => {
    const result = await start(ids.checker);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    runId = result.data.runId;
    expect(result.data).toMatchObject({ badgeCount: 4, matched: 4 });
    const run = await prisma.badgePrint.findUniqueOrThrow({ where: { id: runId }, include: { items: { orderBy: { position: "asc" } } } });
    expect(run).toMatchObject({ eventId: ids.eventA, printedByUserId: ids.checker, badgeCount: 4, layout: "a4", sort: "lastName" });
    expect(run.items.map((item) => item.rsvpId)).toEqual([rsvp.zoe.id, rsvp.anil.id, rsvp.acct.id, rsvp.emile.id]);
    expect(run.items.map((item) => item.position)).toEqual([0, 1, 2, 3]);

    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { action: "BADGES_PRINTED", targetId: runId } });
    expect(audit).toMatchObject({ actorUserId: ids.checker, organisationId: ids.orgA, targetType: "BadgePrint" });
    expect(audit.metadata).toEqual({
      eventId: ids.eventA, badgeCount: 4, matched: 4, layout: "a4", sort: "lastName", reprintOf: null,
      status: "CONFIRMED", crew: "any", checkedIn: "any", team: false, list: null, printed: "any",
    });
    const stored = JSON.stringify(audit.metadata);
    for (const secret of Object.values(rsvp).flatMap((row) => [row.checkInToken, row.scanCode])) expect(stored).not.toContain(secret);
    expect(stored).not.toMatch(/Zo|Kumar|@example/);
  });

  it("hands a batch, QR values included, to the person who started the run only", async () => {
    const result = await batch(ids.checker, runId, 0);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.attendees.map((row) => row.displayName)).toEqual(["Zoë Adams", "Anil Kumar", "Yuki Tanaka", "Émile Zola"]);
    expect(result.data.attendees[0]).toEqual({
      rsvpId: rsvp.zoe.id,
      displayName: "Zoë Adams",
      email: `zoe-${suffix}@example.test`,
      checkInQrToken: rsvp.zoe.scanCode,
      checkInDetails: [],
      registrationDetails: [{ key: "track", label: "Track", value: "Robotics" }],
      teamName: null,
    });
    expect(result.data.attendees[2].email).toBe(`badge-run-guest-account-${suffix}@example.test`);
    // A batch carries check-in codes only: no badge holds the guest's ticket link.
    for (const row of Object.values(rsvp)) expect(JSON.stringify(result)).not.toContain(row.checkInToken);

    // Even an owner cannot fetch someone else's run; past the last batch is missing too.
    for (const actor of [ids.owner, ids.admin]) expect(await batch(actor, runId, 0)).toEqual({ ok: false, error: BADGE_PRINT_RUN_NOT_FOUND_MESSAGE });
    expect(await batch(ids.checker, runId, 1)).toEqual({ ok: false, error: BADGE_PRINT_RUN_NOT_FOUND_MESSAGE });
    // The run through another event, or another organisation.
    expect(await batch(ids.checker, runId, 0, { eventId: ids.eventA2 })).toEqual({ ok: false, error: "Event not found." });
    expect(await batch(ids.ownerB, runId, 0, { organisationSlug: orgBSlug, eventId: ids.eventB })).toEqual({ ok: false, error: BADGE_PRINT_RUN_NOT_FOUND_MESSAGE });
    for (const actor of [ids.member, ids.editor]) expect(await batch(actor, runId, 0)).toEqual({ ok: false, error: "You do not have permission to print badges for this event." });
    expect(await batch(null, runId, 0)).toEqual({ ok: false, error: "You must be signed in." });
  });

  it("closes a run after 24 hours, and when the printer loses check-in access", async () => {
    const created = (await prisma.badgePrint.findUniqueOrThrow({ where: { id: runId } })).createdAt;
    expect((await batch(ids.checker, runId, 0, {}, new Date(created.getTime() + BADGE_PRINT_RUN_OPEN_MS - 1000))).ok).toBe(true);
    expect(await batch(ids.checker, runId, 0, {}, new Date(created.getTime() + BADGE_PRINT_RUN_OPEN_MS))).toEqual({ ok: false, error: BADGE_PRINT_RUN_CLOSED_MESSAGE });

    await prisma.eventCollaborator.updateMany({ where: { eventId: ids.eventA, userId: ids.checker }, data: { permissions: [EventPermission.EDIT_DETAILS] } });
    try {
      expect(await batch(ids.checker, runId, 0)).toEqual({ ok: false, error: "You do not have permission to print badges for this event." });
    } finally {
      await prisma.eventCollaborator.updateMany({ where: { eventId: ids.eventA, userId: ids.checker }, data: { permissions: [EventPermission.CHECK_IN] } });
    }
  });

  it("leaves out a registration rejected after the run started", async () => {
    await prisma.rSVP.update({ where: { id: rsvp.anil.id }, data: { status: RsvpStatus.REJECTED } });
    try {
      const result = await batch(ids.checker, runId, 0);
      expect(result.ok && result.data.attendees.map((row) => row.rsvpId)).toEqual([rsvp.zoe.id, rsvp.acct.id, rsvp.emile.id]);
    } finally {
      await prisma.rSVP.update({ where: { id: rsvp.anil.id }, data: { status: RsvpStatus.CONFIRMED } });
    }
  });

  it("shows print history and finds who has not been printed yet", async () => {
    expect(await names(ids.eventA, { printed: "notPrinted" })).toEqual([]);
    expect(await names(ids.eventA, { printed: "printed" })).toEqual(["Zoë Adams", "Anil Kumar", "Yuki Tanaka", "Émile Zola"]);
    const late = await addRsvp("late", ids.eventA, { guestName: "Lena Late" }, 30);
    expect(await names(ids.eventA, { printed: "notPrinted" })).toEqual(["Lena Late"]);
    const rows = await findBadgeCandidates(ids.eventA, filter(), "lastName");
    expect(rows.find((row) => row.rsvpId === rsvp.zoe.id)).toMatchObject({ timesPrinted: 1 });
    expect(rows.find((row) => row.rsvpId === late.id)).toMatchObject({ timesPrinted: 0, lastPrintedAt: null });

    const mineRuns = await listBadgePrintRuns(ids.eventA, ids.checker);
    expect(mineRuns).toEqual([expect.objectContaining({ id: runId, badgeCount: 4, layout: "a4", sort: "lastName", printedBy: "Runner checker", mine: true, open: true })]);
    const ownerView = await listBadgePrintRuns(ids.eventA, ids.owner);
    expect(ownerView[0]).toMatchObject({ mine: false, open: false });
    expect(await listBadgePrintRuns(ids.eventB, ids.ownerB)).toEqual([]);
  });

  it("reprints the same people in the same order, as a new audited run", async () => {
    await prisma.rSVP.update({ where: { id: rsvp.zoe.id }, data: { status: RsvpStatus.REJECTED } });
    try {
      const result = await createBadgePrintRunForUser(ids.owner, { organisationSlug: orgASlug, eventId: ids.eventA, layout: "single", sort: "firstName", source: { kind: "reprint", runId } });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const run = await prisma.badgePrint.findUniqueOrThrow({ where: { id: result.data.runId }, include: { items: { orderBy: { position: "asc" } } } });
      // The original order and sort; the rejected registration left out.
      expect(run).toMatchObject({ printedByUserId: ids.owner, badgeCount: 3, layout: "single", sort: "lastName" });
      expect(run.items.map((item) => item.rsvpId)).toEqual([rsvp.anil.id, rsvp.acct.id, rsvp.emile.id]);
      const audit = await prisma.auditEvent.findFirstOrThrow({ where: { action: "BADGES_PRINTED", targetId: run.id } });
      expect(audit.metadata).toMatchObject({ reprintOf: runId, status: null, badgeCount: 3 });
    } finally {
      await prisma.rSVP.update({ where: { id: rsvp.zoe.id }, data: { status: RsvpStatus.CONFIRMED } });
    }
    // Another event's run, through this event.
    const otherRun = await prisma.badgePrint.create({ data: { eventId: ids.eventA2, badgeCount: 1, layout: "a4", sort: "lastName" } });
    expect(await createBadgePrintRunForUser(ids.owner, { organisationSlug: orgASlug, eventId: ids.eventA, layout: "a4", sort: "lastName", source: { kind: "reprint", runId: otherRun.id } }))
      .toEqual({ ok: false, error: BADGE_PRINT_RUN_NOT_FOUND_MESSAGE });
  });

  it("takes at most 5,000 badges in one run and pages them in batches of 200", async () => {
    const total = MAX_BADGES_PER_RUN + 3;
    await prisma.rSVP.createMany({
      data: Array.from({ length: total }, (_, index) => ({
        eventId: ids.eventBig,
        attendeeKey: `guest:big-${index}-${suffix}@example.test`,
        guestEmail: `big-${index}-${suffix}@example.test`,
        guestName: `Guest ${String(index).padStart(4, "0")}`,
        createdAt: new Date(Date.UTC(2034, 0, 1) + index * 1000),
      })),
    });
    const result = await createBadgePrintRunForUser(ids.owner, { organisationSlug: orgASlug, eventId: ids.eventBig, layout: "letter", sort: "registration", source: { kind: "filter", filter: filter() } });
    expect(result.ok && result.data).toMatchObject({ badgeCount: MAX_BADGES_PER_RUN, matched: total });
    if (!result.ok) return;
    const big = (index: number) => loadBadgePrintBatchForUser(ids.owner, { organisationSlug: orgASlug, eventId: ids.eventBig, runId: result.data.runId, batch: index });
    const first = await big(0);
    const last = await big(24);
    expect(first.ok && first.data.attendees.length).toBe(200);
    expect(first.ok && first.data.attendees[0].displayName).toBe("Guest 0000");
    expect(last.ok && last.data.attendees.map((row) => row.displayName).at(-1)).toBe("Guest 4999");
    // The rest are next in line for "Not printed yet".
    expect(await names(ids.eventBig, { printed: "notPrinted" }, "registration")).toEqual(["Guest 5000", "Guest 5001", "Guest 5002"]);
  });

  it("keeps two runs started at once apart", async () => {
    const [one, two] = await Promise.all([start(ids.owner), start(ids.admin)]);
    expect(one.ok && two.ok).toBe(true);
    if (!one.ok || !two.ok) return;
    expect(one.data.runId).not.toBe(two.data.runId);
    for (const id of [one.data.runId, two.data.runId]) {
      const items = await prisma.badgePrintItem.findMany({ where: { badgePrintId: id }, orderBy: { position: "asc" } });
      expect(items.map((item) => item.position)).toEqual([0, 1, 2, 3, 4]);
    }
  });

  it("enforces the CHECKs and the one-place-per-registration rule", async () => {
    const insert = (badgeCount: number, layout: string, sort: string) =>
      prisma.$executeRaw`INSERT INTO "BadgePrint" ("id", "eventId", "badgeCount", "layout", "sort") VALUES (${`check-${randomUUID()}`}, ${ids.eventA}, ${badgeCount}, ${layout}, ${sort})`;
    await expect(insert(0, "a4", "lastName")).rejects.toThrow(/BadgePrint_badge_count_range/);
    await expect(insert(5001, "a4", "lastName")).rejects.toThrow(/BadgePrint_badge_count_range/);
    await expect(insert(1, "a3", "lastName")).rejects.toThrow(/BadgePrint_known_layout/);
    await expect(insert(1, "a4", "email")).rejects.toThrow(/BadgePrint_known_sort/);
    await expect(prisma.badgePrintItem.create({ data: { badgePrintId: runId, rsvpId: rsvp.late.id, position: 5000 } })).rejects.toThrow();
    await expect(prisma.badgePrintItem.create({ data: { badgePrintId: runId, rsvpId: rsvp.zoe.id, position: 4 } })).rejects.toThrow();
  });

  it("clears the printer when their account goes, drops a deleted registration, and goes with the event", async () => {
    await prisma.user.delete({ where: { id: ids.checker } });
    userIds.splice(userIds.indexOf(ids.checker), 1);
    expect((await prisma.badgePrint.findUniqueOrThrow({ where: { id: runId } })).printedByUserId).toBeNull();
    expect((await listBadgePrintRuns(ids.eventA, ids.owner)).find((run) => run.id === runId)?.printedBy).toBeNull();

    await prisma.rSVP.delete({ where: { id: rsvp.acct.id } });
    expect(await prisma.badgePrintItem.count({ where: { rsvpId: rsvp.acct.id } })).toBe(0);
    expect(await prisma.badgePrintItem.count({ where: { badgePrintId: runId } })).toBe(3);

    await prisma.event.delete({ where: { id: ids.eventA } });
    expect(await prisma.badgePrint.count({ where: { eventId: ids.eventA } })).toBe(0);
    expect(await prisma.badgePrintItem.count({ where: { badgePrintId: runId } })).toBe(0);
  });
});
