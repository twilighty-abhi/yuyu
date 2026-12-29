import { randomUUID } from "node:crypto";
import { EventGroupRole, EventPrivacyType, EventStatus, OutboxStatus, RsvpStatus } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false }));
const mail = vi.hoisted(() => ({ sendMail: vi.fn(async () => ({ accepted: ["ok"], rejected: [] })) }));
vi.mock("@/lib/email/transporter", () => ({
  getEmailTransport: async () => ({ transporter: { sendMail: mail.sendMail }, from: "Yuyu <noreply@example.test>" }),
  assertEmailAccepted: () => undefined,
}));

import { prisma } from "@/lib/db";
import { cancelGuestBooking, cancelGuestRegistration, loadGuestDataView, removeGuestDetails, requestGuestDataLink } from "@/lib/core/guestData";
import { deliverAccountLifecycleMessage } from "@/lib/accountLifecycleMail";
import { generateGuestDataToken, GUEST_DATA_LINK_INVALID, GUEST_DATA_REQUEST_REPLY, GUEST_DATA_RESEND_MS, guestDataIdentifier } from "@/lib/guestData/rules";
import { generateScanCode, generateViewToken } from "@/lib/passTokens";
import { loadFeatureAdoption } from "@/lib/featureAdoption";
import { ANONYMISED_NAME, isAnonymisedEmail } from "@/lib/personalData/placeholder";

/*
 * Guests' data requests on PostgreSQL (roadmap 2.2,
 * docs/ACCOUNT_DELETION.md#guests-without-an-account): one answer for every
 * address, a link only for addresses with registrations made without an
 * account, stored as a digest, at most one per resend window even under
 * concurrent requests; the linked page reaches only that address's rows
 * (never an account's, another address's or an anonymised one); cancelling
 * moves the waitlist; removing details anonymises through the registry, is
 * audited with counts only, and is safe to press twice at once.
 */

const suffix = randomUUID().replaceAll("-", "").slice(0, 16);
const DAY = 86_400_000;
const orgIds: string[] = [];
const userIds: string[] = [];
const guest = `guest-${suffix}@example.test`;
let sequence = 0;

async function makeOrg(label: string) {
  const org = await prisma.organisation.create({ data: { name: `${label} ${suffix}`, slug: `${label}-${suffix}` } });
  orgIds.push(org.id);
  return org;
}

async function makeEvent(organisationId: string, when: "past" | "future", extra: Record<string, unknown> = {}) {
  sequence += 1;
  const start = when === "future" ? new Date(Date.now() + 30 * DAY) : new Date(Date.now() - 30 * DAY);
  return prisma.event.create({
    data: {
      organisationId,
      title: `Event ${sequence}`,
      slug: `event-${sequence}-${suffix}`,
      startDateTime: start,
      endDateTime: new Date(start.getTime() + 3 * 3_600_000),
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      page: { create: { isPublished: true } },
      ...extra,
    },
  });
}

function register(eventId: string, email: string, extra: Record<string, unknown> = {}) {
  return prisma.rSVP.create({ data: { eventId, guestName: "Guest Person", guestEmail: email, attendeeKey: `guest:${email.toLowerCase()}`, status: RsvpStatus.CONFIRMED, ...extra } });
}

/** A child registered with `parentId` in the same form (the guardian columns a CHECK requires). */
function registerChild(eventId: string, parentId: string, email: string) {
  return prisma.rSVP.create({
    data: { eventId, guestName: "Kid", guestEmail: email, attendeeKey: `child:${parentId}:1`, guardianRsvpId: parentId, guardianName: "Guest Person", guardianEmail: email, guardianConsentAt: new Date(), guardianConsentVersion: "test", status: RsvpStatus.CONFIRMED },
  });
}

/** A link for `address`, as if emailed: the test knows the raw value, the database only its digest. */
async function linkFor(address: string, expires = new Date(Date.now() + 3_600_000)) {
  const token = generateGuestDataToken();
  await prisma.verificationToken.create({ data: { identifier: guestDataIdentifier(address), token: token.hash, expires } });
  return token.raw;
}

const outboxFor = (address: string) => prisma.outboxMessage.findMany({ where: { kind: "guest-data-link", payload: { path: ["to"], equals: address } }, orderBy: { createdAt: "asc" } });

beforeAll(() => {
  process.env.NEXT_PUBLIC_BASE_URL = "https://events.example.test";
});

afterAll(async () => {
  await prisma.rSVP.deleteMany({ where: { OR: [{ event: { organisationId: { in: orgIds } } }] } });
  await prisma.organisation.deleteMany({ where: { id: { in: orgIds } } });
  await prisma.outboxMessage.deleteMany({ where: { kind: "guest-data-link", payload: { path: ["to"], string_contains: suffix } } });
  await prisma.verificationToken.deleteMany({ where: { identifier: { contains: suffix } } });
  await prisma.auditEvent.deleteMany({ where: { OR: [{ organisationId: { in: orgIds } }, { action: "GUEST_DATA_LINK_SENT", createdAt: { gte: new Date(Date.now() - DAY) } }] } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
});

describe.sequential("asking for a link", () => {
  it("answers the same for an unknown address and sends nothing", async () => {
    const unknown = `nobody-${suffix}@example.test`;
    expect(await requestGuestDataLink({ email: unknown })).toEqual({ ok: true, data: { message: GUEST_DATA_REQUEST_REPLY } });
    expect(await prisma.verificationToken.count({ where: { identifier: guestDataIdentifier(unknown) } })).toBe(0);
    expect(await outboxFor(unknown)).toHaveLength(0);
    expect(await requestGuestDataLink({ email: "not an address" })).toEqual({ ok: false, error: "Enter a valid email address." });
    expect(await requestGuestDataLink({ email: guest, extra: true })).toMatchObject({ ok: false });
  });

  it("sends nothing for registrations tied to an account or anonymised", async () => {
    const org = await makeOrg("accounts");
    const event = await makeEvent(org.id, "future");
    const address = `member-${suffix}@example.test`;
    const user = await prisma.user.create({ data: { email: address, name: "Member", emailVerified: new Date() } });
    userIds.push(user.id);
    await prisma.rSVP.create({ data: { eventId: event.id, userId: user.id, attendeeKey: `user:${user.id}`, status: RsvpStatus.CONFIRMED } });
    expect(await requestGuestDataLink({ email: address })).toEqual({ ok: true, data: { message: GUEST_DATA_REQUEST_REPLY } });
    expect(await outboxFor(address)).toHaveLength(0);
    expect(await requestGuestDataLink({ email: "removed+abc@anonymised.invalid" })).toEqual({ ok: true, data: { message: GUEST_DATA_REQUEST_REPLY } });
  });

  it("emails a link stored only as a digest, once per resend window even under concurrent requests", async () => {
    const org = await makeOrg("request");
    const event = await makeEvent(org.id, "future");
    await register(event.id, guest);
    const results = await Promise.all(Array.from({ length: 5 }, () => requestGuestDataLink({ email: `  ${guest.toUpperCase()} ` })));
    for (const result of results) expect(result).toEqual({ ok: true, data: { message: GUEST_DATA_REQUEST_REPLY } });
    const messages = await outboxFor(guest);
    expect(messages).toHaveLength(1);
    const payload = messages[0]!.payload as { to: string; linkUrl: string; expiresAt: string };
    expect(payload.to).toBe(guest);
    expect(payload.linkUrl).toMatch(/^https:\/\/events\.example\.test\/my-data\/[A-Za-z0-9_-]{43}$/);
    const raw = payload.linkUrl.split("/").pop()!;
    const tokens = await prisma.verificationToken.findMany({ where: { identifier: guestDataIdentifier(guest) } });
    expect(tokens).toHaveLength(1);
    expect(tokens[0]!.token).not.toBe(raw);
    expect(tokens[0]!.token).toMatch(/^[a-f0-9]{64}$/);
    expect(tokens[0]!.expires.toISOString()).toBe(payload.expiresAt);
    expect(await loadGuestDataView(raw)).not.toBeNull();

    // The audit row says only that a link went out.
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { action: "GUEST_DATA_LINK_SENT" }, orderBy: { createdAt: "desc" } });
    expect(audit).toMatchObject({ organisationId: null, targetType: null, targetId: null, actorUserId: null });
    expect(JSON.stringify(audit)).not.toContain(guest);
    expect(JSON.stringify(audit)).not.toContain(raw);

    // After the resend window a new link is sent and the earlier one keeps working.
    const afterWindow = new Date(Date.now() + GUEST_DATA_RESEND_MS + 60_000);
    await requestGuestDataLink({ email: guest }, afterWindow);
    expect(await outboxFor(guest)).toHaveLength(2);
    expect(await prisma.verificationToken.count({ where: { identifier: guestDataIdentifier(guest) } })).toBe(2);
    expect(await loadGuestDataView(raw)).not.toBeNull();
  });

  it("delivers only while the link exists and has not expired", async () => {
    const [message] = await outboxFor(guest);
    expect(await deliverAccountLifecycleMessage("guest-data-link", message!.payload, "<m1@test>")).toBe("sent");
    expect(mail.sendMail).toHaveBeenCalledTimes(1);
    const sent = (mail.sendMail.mock.calls[0] as unknown as [{ to: string; text: string; messageId: string }])[0];
    expect(sent.to).toBe(guest);
    expect(sent.messageId).toBe("<m1@test>");
    expect(sent.text).toContain((message!.payload as { linkUrl: string }).linkUrl);
    expect(await deliverAccountLifecycleMessage("guest-data-link", { ...(message!.payload as object), expiresAt: new Date(Date.now() - 1000).toISOString() }, "<m2@test>")).toBe("drop");
    expect(await deliverAccountLifecycleMessage("guest-data-link", { ...(message!.payload as object), expiresAt: new Date(Date.now() + 1_800_000).toISOString() }, "<m3@test>")).toBe("drop");
    expect(await deliverAccountLifecycleMessage("guest-data-link", { to: guest }, "<m4@test>")).toBe("invalid");
    await prisma.verificationToken.deleteMany({ where: { identifier: guestDataIdentifier(guest) } });
    expect(await deliverAccountLifecycleMessage("guest-data-link", message!.payload, "<m5@test>")).toBe("drop");
    expect(mail.sendMail).toHaveBeenCalledTimes(1);
  });
});

describe.sequential("the linked page", () => {
  it("refuses malformed, unknown and expired links with one answer", async () => {
    expect(await loadGuestDataView("nope")).toBeNull();
    expect(await loadGuestDataView(generateGuestDataToken().raw)).toBeNull();
    const expired = await linkFor(guest, new Date(Date.now() - 1000));
    expect(await loadGuestDataView(expired)).toBeNull();
    const result = await cancelGuestRegistration(expired, { rsvpId: "x" });
    expect(result).toEqual({ ok: false, error: GUEST_DATA_LINK_INVALID });
    expect(await removeGuestDetails(expired, { rsvpIds: ["x"] })).toEqual({ ok: false, error: GUEST_DATA_LINK_INVALID });
    expect(await cancelGuestBooking(expired, { bookingId: "x" })).toEqual({ ok: false, error: GUEST_DATA_LINK_INVALID });
  });

  it("lists only this address's registrations made without an account, across organisations", async () => {
    const first = await makeOrg("first");
    const second = await makeOrg("second");
    const upcoming = await makeEvent(first.id, "future");
    const past = await makeEvent(second.id, "past");
    const mine = await register(upcoming.id, `List-${suffix}@Example.test`.toLowerCase(), { guestEmail: `List-${suffix}@Example.test` });
    const mineChild = await registerChild(upcoming.id, mine.id, `list-${suffix}@example.test`);
    const minePast = await register(past.id, `list-${suffix}@example.test`);
    const theirs = await register(upcoming.id, `other-list-${suffix}@example.test`);
    const user = await prisma.user.create({ data: { email: `list-account-${suffix}@example.test`, name: "Account" } });
    userIds.push(user.id);
    // Same address, but tied to an account: managed by signing in, never listed.
    const linked = await prisma.rSVP.create({ data: { eventId: past.id, userId: user.id, guestEmail: `list-${suffix}@example.test`, attendeeKey: `guest:list-${suffix}@example.test`, status: RsvpStatus.CONFIRMED } }).catch(() => null);

    const view = await loadGuestDataView(await linkFor(`list-${suffix}@example.test`));
    expect(view).not.toBeNull();
    expect(view!.maskedAddress).toBe("l•••@example.test");
    const ids = view!.registrations.map((row) => row.id).sort();
    expect(ids).toEqual([mine.id, minePast.id].sort());
    expect(ids).not.toContain(theirs.id);
    expect(ids).not.toContain(mineChild.id);
    if (linked) expect(ids).not.toContain(linked.id);
    const upcomingRow = view!.registrations.find((row) => row.id === mine.id)!;
    expect(upcomingRow).toMatchObject({ action: "cancel", children: ["Kid"], organisationName: first.name });
    expect(view!.registrations.find((row) => row.id === minePast.id)).toMatchObject({ action: "remove", organisationName: second.name });
    // The DTO never carries an address, token or ticket.
    const serialised = JSON.stringify(view);
    expect(serialised).not.toContain(`list-${suffix}@example.test`);
    expect(serialised).not.toContain(mine.checkInToken);
  });
});

describe.sequential("cancelling", () => {
  it("cancels the address's own upcoming registration and moves the waitlist up", async () => {
    const org = await makeOrg("cancel");
    const event = await makeEvent(org.id, "future", { capacity: 1 });
    const address = `cancel-${suffix}@example.test`;
    const mine = await register(event.id, address);
    const waiting = await register(event.id, `waiting-${suffix}@example.test`, { status: RsvpStatus.WAITLISTED });
    const token = await linkFor(address);
    expect(await cancelGuestRegistration(token, { rsvpId: mine.id })).toMatchObject({ ok: true });
    expect(await prisma.rSVP.count({ where: { id: mine.id } })).toBe(0);
    expect((await prisma.rSVP.findUniqueOrThrow({ where: { id: waiting.id } })).status).toBe(RsvpStatus.CONFIRMED);
  });

  it("never reaches another address's or an account's registration", async () => {
    const org = await makeOrg("cross");
    const event = await makeEvent(org.id, "future");
    const address = `cross-${suffix}@example.test`;
    const theirs = await register(event.id, `victim-${suffix}@example.test`);
    const user = await prisma.user.create({ data: { email: address, name: "Has account" } });
    userIds.push(user.id);
    const accountOwned = await prisma.rSVP.create({ data: { eventId: event.id, userId: user.id, attendeeKey: `user:${user.id}`, guestEmail: address, status: RsvpStatus.CONFIRMED } });
    const token = await linkFor(address);
    for (const id of [theirs.id, accountOwned.id, "missing"]) {
      const result = await cancelGuestRegistration(token, { rsvpId: id });
      expect(result.ok).toBe(false);
      expect(await removeGuestDetails(token, { rsvpIds: [id] })).toMatchObject({ ok: false });
    }
    expect(await prisma.rSVP.count({ where: { id: { in: [theirs.id, accountOwned.id] } } })).toBe(2);
    expect((await prisma.rSVP.findUniqueOrThrow({ where: { id: theirs.id } })).guestEmail).toBe(`victim-${suffix}@example.test`);
  });

  it("refuses ended, crew, declined and checked-in registrations, and cancels a family together", async () => {
    const org = await makeOrg("refuse");
    const future = await makeEvent(org.id, "future");
    const past = await makeEvent(org.id, "past");
    const address = `refuse-${suffix}@example.test`;
    const token = await linkFor(address);
    const ended = await register(past.id, address);
    const declined = await register(future.id, address, { status: RsvpStatus.REJECTED });
    const second = await makeEvent(org.id, "future");
    const checkedIn = await register(second.id, address, { checkedInAt: new Date() });
    const third = await makeEvent(org.id, "future");
    const crew = await register(third.id, address, { isCrew: true });
    expect(await cancelGuestRegistration(token, { rsvpId: ended.id })).toMatchObject({ ok: false, error: expect.stringContaining("has ended") });
    expect(await cancelGuestRegistration(token, { rsvpId: declined.id })).toMatchObject({ ok: false, error: expect.stringContaining("declined") });
    expect(await cancelGuestRegistration(token, { rsvpId: checkedIn.id })).toMatchObject({ ok: false, error: expect.stringContaining("checked in") });
    expect(await cancelGuestRegistration(token, { rsvpId: crew.id })).toMatchObject({ ok: false, error: expect.stringContaining("crew") });
    expect(await prisma.rSVP.count({ where: { id: { in: [ended.id, declined.id, checkedIn.id, crew.id] } } })).toBe(4);

    const fourth = await makeEvent(org.id, "future");
    const parent = await register(fourth.id, address);
    const child = await registerChild(fourth.id, parent.id, address);
    expect(await cancelGuestRegistration(token, { rsvpId: parent.id })).toMatchObject({ ok: true, data: { cancelled: true, children: 1 } });
    expect(await prisma.rSVP.count({ where: { id: { in: [parent.id, child.id] } } })).toBe(0);
  });

  it("lists a sponsor staff pass: never cancelled while the event runs, details removable once it has ended", async () => {
    const org = await makeOrg("staff");
    const future = await makeEvent(org.id, "future");
    const past = await makeEvent(org.id, "past");
    const address = `staff-${suffix}@example.test`;
    const staffPass = async (eventId: string) => {
      const sponsor = await prisma.eventSponsor.create({ data: { eventId, name: `Sponsor ${suffix}`, staffPassLimit: 2 } });
      return prisma.rSVP.create({ data: { eventId, guestName: "Booth Person", guestEmail: address, attendeeKey: `sponsor:${sponsor.id}:${address}`, status: RsvpStatus.CONFIRMED, sponsorId: sponsor.id } });
    };
    const running = await staffPass(future.id);
    const ended = await staffPass(past.id);
    // Another address's staff pass on the same event stays out of reach.
    const otherSponsor = await prisma.eventSponsor.create({ data: { eventId: past.id, name: `Other ${suffix}`, staffPassLimit: 1 } });
    const other = await prisma.rSVP.create({ data: { eventId: past.id, guestName: "Other", guestEmail: `other-staff-${suffix}@example.test`, attendeeKey: `sponsor:${otherSponsor.id}:other-staff-${suffix}@example.test`, status: RsvpStatus.CONFIRMED, sponsorId: otherSponsor.id } });

    // A staff pass alone is enough for a link.
    expect(await requestGuestDataLink({ email: address })).toEqual({ ok: true, data: { message: GUEST_DATA_REQUEST_REPLY } });
    expect(await outboxFor(address)).toHaveLength(1);

    const token = await linkFor(address);
    const view = (await loadGuestDataView(token))!;
    expect(Object.fromEntries(view.registrations.map((row) => [row.id, row.action]))).toEqual({ [running.id]: "staff_pass", [ended.id]: "remove" });
    expect(await cancelGuestRegistration(token, { rsvpId: running.id })).toMatchObject({ ok: false, error: expect.stringContaining("staff pass") });
    expect(await prisma.rSVP.count({ where: { id: running.id } })).toBe(1);

    expect(await removeGuestDetails(token, { rsvpIds: [running.id, ended.id, other.id] })).toEqual({ ok: true, data: { registrations: 1, bookings: 0 } });
    const removed = await prisma.rSVP.findUniqueOrThrow({ where: { id: ended.id } });
    expect(removed.guestName).toBe(ANONYMISED_NAME);
    expect(isAnonymisedEmail(removed.guestEmail)).toBe(true);
    expect(removed.attendeeKey).toBe(`removed:${ended.id}`);
    expect((await prisma.rSVP.findUniqueOrThrow({ where: { id: running.id } })).guestEmail).toBe(address);
    expect((await prisma.rSVP.findUniqueOrThrow({ where: { id: other.id } })).guestEmail).toBe(`other-staff-${suffix}@example.test`);
    expect((await loadGuestDataView(token))!.registrations.map((row) => row.id)).toEqual([running.id]);
  });

  it("does not list a declined child, which stays when the parent cancels", async () => {
    const org = await makeOrg("kids");
    const event = await makeEvent(org.id, "future");
    const address = `kids-${suffix}@example.test`;
    const parent = await register(event.id, address);
    const kept = await registerChild(event.id, parent.id, address);
    const declined = await prisma.rSVP.create({
      data: { eventId: event.id, guestName: "Declined Kid", guestEmail: address, attendeeKey: `child:${parent.id}:2`, guardianRsvpId: parent.id, guardianName: "Guest Person", guardianEmail: address, guardianConsentAt: new Date(), guardianConsentVersion: "test", status: RsvpStatus.REJECTED },
    });
    const token = await linkFor(address);
    const listed = (await loadGuestDataView(token))!.registrations.find((row) => row.id === parent.id);
    expect(listed?.children).toEqual(["Kid"]);
    expect(await cancelGuestRegistration(token, { rsvpId: parent.id })).toMatchObject({ ok: true });
    expect(await prisma.rSVP.count({ where: { id: { in: [parent.id, kept.id] } } })).toBe(0);
    expect(await prisma.rSVP.count({ where: { id: declined.id } })).toBe(1);
  });
});

describe.sequential("removing details", () => {
  it("anonymises ended registrations through the registry, with counts-only audit, and skips the rest", async () => {
    const org = await makeOrg("remove");
    const past = await makeEvent(org.id, "past");
    const future = await makeEvent(org.id, "future");
    const address = `remove-${suffix}@example.test`;
    const ended = await register(past.id, address, { checkedInAt: new Date(Date.now() - 30 * DAY) });
    const child = await registerChild(past.id, ended.id, address);
    const upcoming = await register(future.id, address);
    const neighbour = await register(past.id, `neighbour-${suffix}@example.test`);
    const token = await linkFor(address);
    // Mail about the ended registration (queued and already sent) goes with its details; the upcoming one's stays.
    const queued = await prisma.outboxMessage.create({ data: { kind: "event-broadcast", payload: { to: address, broadcastId: `b-${suffix}`, rsvpId: ended.id } } });
    const sent = await prisma.outboxMessage.create({ data: { kind: "rsvp-confirmation", status: OutboxStatus.SENT, sentAt: new Date(), payload: { to: address, eventTitle: "Event", status: "CONFIRMED", checkInToken: ended.checkInToken } } });
    const kept = await prisma.outboxMessage.create({ data: { kind: "rsvp-confirmation", payload: { to: address, eventTitle: "Event", status: "CONFIRMED", checkInToken: upcoming.checkInToken } } });

    expect(await removeGuestDetails(token, { rsvpIds: [upcoming.id] })).toMatchObject({ ok: false, error: expect.stringContaining("Nothing was removed") });
    expect(await removeGuestDetails(token, { rsvpIds: [ended.id, upcoming.id, neighbour.id] })).toEqual({ ok: true, data: { registrations: 1, bookings: 0 } });
    expect(await prisma.outboxMessage.findMany({ where: { id: { in: [queued.id, sent.id, kept.id] } }, select: { id: true } })).toEqual([{ id: kept.id }]);
    await prisma.outboxMessage.delete({ where: { id: kept.id } });

    const after = await prisma.rSVP.findUniqueOrThrow({ where: { id: ended.id } });
    expect(after.guestName).toBe(ANONYMISED_NAME);
    expect(isAnonymisedEmail(after.guestEmail)).toBe(true);
    expect(after.attendeeKey).toBe(`removed:${ended.id}`);
    expect(after.checkedInAt).not.toBeNull();
    const kid = await prisma.rSVP.findUniqueOrThrow({ where: { id: child.id } });
    expect(isAnonymisedEmail(kid.guestEmail)).toBe(true);
    expect(isAnonymisedEmail(kid.guardianEmail)).toBe(true);
    expect((await prisma.rSVP.findUniqueOrThrow({ where: { id: upcoming.id } })).guestEmail).toBe(address);
    expect((await prisma.rSVP.findUniqueOrThrow({ where: { id: neighbour.id } })).guestEmail).toBe(`neighbour-${suffix}@example.test`);

    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { action: "GUEST_DATA_REMOVED", organisationId: org.id } });
    expect(audit.metadata).toEqual({ source: "guest_link", registrations: 1, bookings: 0 });
    expect(audit.actorUserId).toBeNull();
    // Gone from the list, which now holds only the upcoming one.
    expect((await loadGuestDataView(token))!.registrations.map((row) => row.id)).toEqual([upcoming.id]);
  });

  it("removes once when pressed twice at the same time", async () => {
    const org = await makeOrg("race");
    const past = await makeEvent(org.id, "past");
    const address = `race-${suffix}@example.test`;
    const ended = await register(past.id, address);
    const token = await linkFor(address);
    const results = await Promise.all([removeGuestDetails(token, { rsvpIds: [ended.id] }), removeGuestDetails(token, { rsvpIds: [ended.id] })]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(await prisma.auditEvent.count({ where: { action: "GUEST_DATA_REMOVED", organisationId: org.id } })).toBe(1);
  });

  it("shows on the super-admin Adoption page as counts", async () => {
    const adoption = await loadFeatureAdoption();
    expect(adoption.guestDataRequests.linksSent).toBeGreaterThanOrEqual(1);
    expect(adoption.guestDataRequests.removals).toBeGreaterThanOrEqual(2);
  });
});

describe.sequential("event-group bookings", () => {
  async function makeGroup(organisationId: string, when: "past" | "future") {
    sequence += 1;
    const start = when === "future" ? new Date(Date.now() + 30 * DAY) : new Date(Date.now() - 30 * DAY);
    const end = new Date(start.getTime() + DAY);
    const group = await prisma.eventGroup.create({ data: { organisationId, title: `Group ${sequence}`, slug: `group-${sequence}-${suffix}`, startDateTime: start, endDateTime: end, timezone: "UTC", isPublished: true } });
    const main = await makeEvent(organisationId, when, { eventGroupId: group.id, groupRole: EventGroupRole.MAIN_ENTRY });
    return { group, main };
  }

  async function book(groupId: string, eventId: string, contactEmail: string, userId: string | null = null) {
    sequence += 1;
    const booking = await prisma.passBooking.create({ data: { eventGroupId: groupId, contactName: "Contact Person", contactEmail, userId, manageTokenHash: `guest-data-${sequence}-${suffix}` } });
    const pass = await prisma.pass.create({ data: { bookingId: booking.id, eventGroupId: groupId, name: "Contact Person", scanCode: generateScanCode(), viewToken: generateViewToken() } });
    const rsvp = await prisma.rSVP.create({ data: { eventId, passId: pass.id, attendeeKey: `pass:${pass.id}`, guestName: "Contact Person", guestEmail: contactEmail, status: RsvpStatus.CONFIRMED } });
    return { booking, pass, rsvp };
  }

  it("lists the address's bookings, cancels a running one and removes details from an ended one", async () => {
    const org = await makeOrg("groups");
    const address = `booker-${suffix}@example.test`;
    const running = await makeGroup(org.id, "future");
    const ended = await makeGroup(org.id, "past");
    const live = await book(running.group.id, running.main.id, address);
    const old = await book(ended.group.id, ended.main.id, address);
    const someoneElse = await book(running.group.id, running.main.id, `someone-${suffix}@example.test`);
    const user = await prisma.user.create({ data: { email: `booker-account-${suffix}@example.test`, name: "Booker account" } });
    userIds.push(user.id);
    // The same contact address, but booked while signed in: managed from the account, never here.
    const third = await makeGroup(org.id, "past");
    const accountBooking = await book(third.group.id, third.main.id, address, user.id);
    const token = await linkFor(address);

    const view = await loadGuestDataView(token);
    expect(view!.bookings.map((row) => [row.id, row.action]).sort()).toEqual([[live.booking.id, "cancel"], [old.booking.id, "remove"]].sort());
    expect(view!.bookings.find((row) => row.id === live.booking.id)).toMatchObject({ people: 1, registrations: 1 });

    for (const id of [someoneElse.booking.id, accountBooking.booking.id]) {
      expect((await cancelGuestBooking(token, { bookingId: id })).ok).toBe(false);
      expect((await removeGuestDetails(token, { bookingIds: [id] })).ok).toBe(false);
    }
    expect((await cancelGuestBooking(token, { bookingId: old.booking.id })).ok).toBe(false);
    expect((await removeGuestDetails(token, { bookingIds: [live.booking.id] })).ok).toBe(false);

    expect(await cancelGuestBooking(token, { bookingId: live.booking.id })).toEqual({ ok: true, data: { cancelled: 1, kept: [] } });
    expect(await prisma.rSVP.count({ where: { id: live.rsvp.id } })).toBe(0);
    expect(await prisma.rSVP.count({ where: { id: someoneElse.rsvp.id } })).toBe(1);

    expect(await removeGuestDetails(token, { bookingIds: [old.booking.id] })).toEqual({ ok: true, data: { registrations: 0, bookings: 1 } });
    const anonymised = await prisma.passBooking.findUniqueOrThrow({ where: { id: old.booking.id } });
    expect(anonymised.contactName).toBe(ANONYMISED_NAME);
    expect(isAnonymisedEmail(anonymised.contactEmail)).toBe(true);
    expect(anonymised.dataRemovedAt).not.toBeNull();
    expect(isAnonymisedEmail((await prisma.rSVP.findUniqueOrThrow({ where: { id: old.rsvp.id } })).guestEmail)).toBe(true);
    expect((await prisma.passBooking.findUniqueOrThrow({ where: { id: accountBooking.booking.id } })).contactName).toBe("Contact Person");
  });
});
