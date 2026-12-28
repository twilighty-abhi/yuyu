import { createHash, randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { EventEntryMode, EventGroupRole, EventPrivacyType, EventStatus, MembershipRole, RsvpStatus } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const identity = vi.hoisted(() => ({ id: "" }));
const stationCookie = vi.hoisted(() => ({ value: "" }));
const drawnQr = vi.hoisted(() => ({ values: [] as string[] }));
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id } } : null) }));
vi.mock("@/lib/actionRateLimit", () => ({
  isActionRateLimited: async () => false,
  isUserRateLimited: async () => false,
  isRegistrationRateLimited: async () => false,
  checkSignInRateLimit: async () => ({ limited: false, accountLimitTripped: false }),
}));
vi.mock("@/lib/outboxWorker", () => ({ startOutboxWorker: () => {} }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => (stationCookie.value ? { value: stationCookie.value } : undefined) }),
  headers: async () => new Headers({ "x-real-ip": "203.0.113.9" }),
}));
vi.mock("@/lib/rateLimit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/rateLimit")>()),
  checkRateLimitById: async () => true,
  getClientIpFromHeaders: () => "203.0.113.9",
}));
// The downloaded ticket image: record what its QR is asked to hold.
vi.mock("qrcode", () => ({
  default: {
    toString: async (value: string) => {
      drawnQr.values.push(value);
      return `<svg xmlns="http://www.w3.org/2000/svg" width="520" height="520"><rect width="520" height="520" fill="#111111"/></svg>`;
    },
  },
}));

import { prisma } from "@/lib/db";
import { isScanCodeShape, isTicketScanCodeShape } from "@/lib/passPaths";
import { generateScanCode } from "@/lib/passTokens";
import { badgeQrValue, resolvePassScanCode, scannedTicketWhere } from "@/lib/core/passScan";
import { checkInByTokenForUser, downloadOfflineCheckInRosterForUser, fastScanForUser, previewCheckInByRsvpIdForUser, previewCheckInByTokenForUser } from "@/lib/core/checkin";
import { checkInToListForUser, createCheckInListForUser } from "@/lib/core/checkinLists";
import { cancelRsvpForUser } from "@/lib/core/rsvpCancel";
import { deleteRsvpForUser, restoreRsvpForUser } from "@/lib/core/rsvpAdmin";
import { resolveAgendaHolder } from "@/lib/core/agenda";
import { removeTicketPushDevice } from "@/lib/core/push";
import { findTicketCheckIn } from "@/lib/ticketCheckInState";
import { loadTicketCalendar } from "@/lib/calendarFeeds";
import { findFeedbackTicket } from "@/lib/feedback";
import { loadAttendeeShareCard } from "@/lib/shareKitData";
import { ticketWalletContent } from "@/lib/wallet/source";
import { createCheckInStationProof } from "@/lib/checkInStation";
import { POST as stationPost } from "@/app/api/check-in/station/route";
import { GET as downloadTicket } from "@/app/api/ticket/[token]/download/route";
import { GET as ticketStatus } from "@/app/api/ticket/[token]/status/route";
import { POST as mobileLogin } from "@/app/api/mobile/v1/auth/login/route";
import { POST as mobileCheckIn } from "@/app/api/mobile/v1/orgs/[orgSlug]/events/[eventId]/check-in/route";
import { GET as mobileRoster } from "@/app/api/mobile/v1/orgs/[orgSlug]/events/[eventId]/check-in/roster/route";
import { GET as mobileRegistrations } from "@/app/api/mobile/v1/me/registrations/route";
import { POST as mobileRsvp } from "@/app/api/mobile/v1/rsvp/route";
import { GET as mobilePublicEvent } from "@/app/api/mobile/v1/public/events/[orgSlug]/[eventSlug]/route";

/*
 * Ticket check-in codes (docs/SECURITY.md, "Ticket check-in codes"): the QR
 * of an ordinary registration holds `RSVP.scanCode`, which checks its holder
 * in and does nothing else. The ticket token (the guest's own link) is still
 * accepted at check-in, for QR codes issued earlier, and never reaches
 * check-in staff.
 */

const suffix = randomUUID().replaceAll("-", "");
const PASSWORD = "correct horse battery staple";
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
let organisationId = "";
let otherOrganisationId = "";
let orgSlug = "";
let ownerId = "";
let outsiderId = "";
let eventId = "";
let otherEventId = "";
let foreignEventId = "";
let previousAuthSecret: string | undefined;
let sequence = 0;

async function makeEvent(label: string, options: { organisationId?: string; start?: Date; pin?: boolean } = {}) {
  const start = options.start ?? new Date("2035-06-01T09:00:00.000Z");
  const event = await prisma.event.create({
    data: {
      organisationId: options.organisationId ?? organisationId,
      title: `Codes ${label}`,
      slug: `codes-${label}-${suffix}`,
      startDateTime: start,
      endDateTime: new Date(start.getTime() + 8 * 60 * 60 * 1000),
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      capacity: 500,
      checkInStationPinHash: options.pin ? "$2a$12$placeholderplaceholderplaceholderplaceholderpla" : null,
      page: { create: { isPublished: true } },
    },
  });
  return event.id;
}

async function makeGuest(event = eventId, status: RsvpStatus = RsvpStatus.CONFIRMED) {
  sequence += 1;
  const email = `codes-guest-${sequence}-${suffix}@example.test`;
  return prisma.rSVP.create({ data: { eventId: event, attendeeKey: `guest:${email}`, guestEmail: email, guestName: `Guest ${sequence}`, status } });
}

const desk = (event: string, rawInput: string) => ({ organisationSlug: orgSlug, eventId: event, rawInput });
const checkedInAt = async (id: string) => (await prisma.rSVP.findUniqueOrThrow({ where: { id }, select: { checkedInAt: true } })).checkedInAt;

beforeAll(async () => {
  previousAuthSecret = process.env.AUTH_SECRET;
  process.env.AUTH_SECRET = "ticket-scan-code-test-secret-0123456789";
  orgSlug = `codes-${suffix}`;
  const owner = await prisma.user.create({ data: { email: `codes-owner-${suffix}@example.test`, name: "Codes Owner", emailVerified: new Date(), passwordHash: await bcrypt.hash(PASSWORD, 4) } });
  ownerId = owner.id;
  const outsider = await prisma.user.create({ data: { email: `codes-outsider-${suffix}@example.test`, name: "Codes Outsider", emailVerified: new Date() } });
  outsiderId = outsider.id;
  const org = await prisma.organisation.create({ data: { name: `Codes ${suffix}`, slug: orgSlug, walletPassesEnabled: true, memberships: { create: { userId: ownerId, role: MembershipRole.OWNER } } } });
  organisationId = org.id;
  const other = await prisma.organisation.create({ data: { name: `Codes other ${suffix}`, slug: `codes-other-${suffix}`, memberships: { create: { userId: outsiderId, role: MembershipRole.OWNER } } } });
  otherOrganisationId = other.id;
  eventId = await makeEvent("main");
  otherEventId = await makeEvent("second");
  foreignEventId = await makeEvent("foreign", { organisationId: otherOrganisationId });
});

afterAll(async () => {
  if (previousAuthSecret === undefined) delete process.env.AUTH_SECRET;
  else process.env.AUTH_SECRET = previousAuthSecret;
  for (const id of [organisationId, otherOrganisationId]) {
    if (!id) continue;
    await prisma.rSVP.deleteMany({ where: { event: { organisationId: id } } });
    await prisma.organisation.deleteMany({ where: { id } });
  }
  await prisma.user.deleteMany({ where: { id: { in: [ownerId, outsiderId].filter(Boolean) } } });
  await prisma.$disconnect();
});

describe("every registration has its own check-in code", () => {
  it("gives each new registration a random code that is never its ticket token", async () => {
    const first = await makeGuest();
    const second = await makeGuest();
    for (const rsvp of [first, second]) {
      expect(isTicketScanCodeShape(rsvp.scanCode)).toBe(true);
      // Apps released before these codes look `yyp_`-shaped scans up among their pass hashes.
      expect(isScanCodeShape(rsvp.scanCode)).toBe(true);
      expect(rsvp.scanCode).not.toBe(rsvp.checkInToken);
      expect(rsvp.scanCode).not.toContain(rsvp.checkInToken);
      expect(isTicketScanCodeShape(rsvp.checkInToken)).toBe(false);
    }
    expect(first.scanCode).not.toBe(second.scanCode);
    // A pass code and a ticket's check-in code never share a shape.
    expect(isTicketScanCodeShape(generateScanCode())).toBe(false);
    expect(badgeQrValue(first)).toBe(first.scanCode);
    expect(scannedTicketWhere(first.scanCode)).toEqual({ scanCode: first.scanCode });
    expect(scannedTicketWhere(first.checkInToken)).toEqual({ checkInToken: first.checkInToken });
  });

  it("gives a code to rows written without one, whatever inserts them", async () => {
    const id = `raw-${suffix}`;
    await prisma.$executeRaw`INSERT INTO "RSVP" ("id", "eventId", "attendeeKey", "guestEmail", "checkInToken") VALUES (${id}, ${eventId}, ${`guest:raw-${suffix}@example.test`}, ${`raw-${suffix}@example.test`}, ${`rawtoken${suffix}`})`;
    const row = await prisma.rSVP.findUniqueOrThrow({ where: { id } });
    expect(isTicketScanCodeShape(row.scanCode)).toBe(true);
    // The column never takes anything but a check-in code, and never a duplicate.
    await expect(prisma.rSVP.update({ where: { id }, data: { scanCode: row.checkInToken } })).rejects.toThrow();
    const taken = await makeGuest();
    await expect(prisma.rSVP.update({ where: { id }, data: { scanCode: taken.scanCode } })).rejects.toThrow();
  });

  it("keeps the code when a registration is removed and restored with Undo", async () => {
    const guest = await makeGuest();
    const removed = await deleteRsvpForUser(ownerId, { organisationSlug: orgSlug, eventId, rsvpId: guest.id });
    expect(removed.ok).toBe(true);
    if (!removed.ok || !removed.data) throw new Error("no undo id");
    expect(await prisma.rSVP.findUnique({ where: { id: guest.id } })).toBeNull();
    const restored = await restoreRsvpForUser(ownerId, { organisationSlug: orgSlug, undoId: (removed.data as { undoId: string }).undoId });
    expect(restored.ok).toBe(true);
    const back = await prisma.rSVP.findUniqueOrThrow({ where: { checkInToken: guest.checkInToken } });
    expect(back.scanCode).toBe(guest.scanCode);
  });
});

describe("check-in accepts the check-in code and the ticket token of older QR codes", () => {
  it("checks in at the desk with either, and never answers with the ticket token", async () => {
    const fresh = await makeGuest();
    const preview = await previewCheckInByTokenForUser(ownerId, desk(eventId, fresh.scanCode));
    expect(preview).toMatchObject({ ok: true, data: { rsvpId: fresh.id, checkInQrToken: fresh.scanCode, gate: { ok: true } } });
    const done = await checkInByTokenForUser(ownerId, desk(eventId, fresh.scanCode));
    expect(done).toMatchObject({ ok: true, data: { rsvpId: fresh.id, alreadyCheckedIn: false, checkInQrToken: fresh.scanCode } });
    expect(await checkedInAt(fresh.id)).not.toBeNull();

    // A ticket issued before check-in codes: its QR (or pasted link) holds the token.
    const older = await makeGuest();
    for (const rawInput of [older.checkInToken, `https://events.example.test/ticket/${older.checkInToken}`]) {
      const olderPreview = await previewCheckInByTokenForUser(ownerId, desk(eventId, rawInput));
      expect(olderPreview).toMatchObject({ ok: true, data: { rsvpId: older.id, checkInQrToken: older.scanCode } });
      expect(JSON.stringify(olderPreview)).not.toContain(older.checkInToken);
    }
    const olderDone = await checkInByTokenForUser(ownerId, desk(eventId, older.checkInToken));
    expect(olderDone).toMatchObject({ ok: true, data: { rsvpId: older.id, alreadyCheckedIn: false } });
    expect(JSON.stringify(olderDone)).not.toContain(older.checkInToken);
    expect(await checkedInAt(older.id)).not.toBeNull();

    // Search results and their preview carry the code for the badge, never the token.
    const bySearch = await previewCheckInByRsvpIdForUser(ownerId, { organisationSlug: orgSlug, eventId, rsvpId: older.id });
    expect(bySearch).toMatchObject({ ok: true, data: { checkInQrToken: older.scanCode } });
    expect(JSON.stringify(bySearch)).not.toContain(older.checkInToken);
  });

  it("fast scan takes the code, and keeps the status rules", async () => {
    const guest = await makeGuest();
    expect(await fastScanForUser(ownerId, desk(eventId, guest.scanCode))).toMatchObject({ ok: true, data: { rsvpId: guest.id, alreadyCheckedIn: false } });
    const waiting = await makeGuest(eventId, RsvpStatus.WAITLISTED);
    expect(await checkInByTokenForUser(ownerId, desk(eventId, waiting.scanCode))).toMatchObject({ ok: false, needsForce: true });
    const pending = await makeGuest(eventId, RsvpStatus.PENDING_APPROVAL);
    expect(await checkInByTokenForUser(ownerId, desk(eventId, pending.scanCode))).toMatchObject({ ok: false });
    expect(await checkedInAt(waiting.id)).toBeNull();
    expect(await checkedInAt(pending.id)).toBeNull();
  });

  it("stays bound to the event and the organisation", async () => {
    const guest = await makeGuest();
    expect(await checkInByTokenForUser(ownerId, desk(otherEventId, guest.scanCode))).toEqual({ ok: false, error: "This ticket is not for this event." });
    // Another organisation's staff can't act on the code at their own event, nor reach this one.
    identity.id = outsiderId;
    expect(await checkInByTokenForUser(outsiderId, { organisationSlug: `codes-other-${suffix}`, eventId: foreignEventId, rawInput: guest.scanCode })).toEqual({ ok: false, error: "This ticket is not for this event." });
    expect(await checkInByTokenForUser(outsiderId, desk(eventId, guest.scanCode))).toMatchObject({ ok: false });
    expect(await checkInByTokenForUser(null, desk(eventId, guest.scanCode))).toMatchObject({ ok: false });
    identity.id = "";
    expect(await checkedInAt(guest.id)).toBeNull();
    // An unknown code of the right shape is an unknown ticket, and is never taken for a pass.
    const unknown = `yyp_t_${"A".repeat(27)}`;
    expect(await checkInByTokenForUser(ownerId, desk(eventId, unknown))).toEqual({ ok: false, error: "No matching ticket found." });
    expect(await resolvePassScanCode({ id: eventId, organisationId, eventGroupId: "any-group" }, guest.scanCode)).toEqual({ kind: "unknown" });
  });

  it("checks in to a list with either", async () => {
    const list = await createCheckInListForUser(ownerId, { organisationSlug: orgSlug, eventId, name: `Lunch ${suffix.slice(0, 6)}` });
    if (!list.ok || !list.data) throw new Error("no list");
    const listId = (list.data as { id: string }).id;
    const fresh = await makeGuest();
    const older = await makeGuest();
    expect(await checkInToListForUser(ownerId, { organisationSlug: orgSlug, eventId, listId, rawInput: fresh.scanCode })).toMatchObject({ ok: true });
    expect(await checkInToListForUser(ownerId, { organisationSlug: orgSlug, eventId, listId, rawInput: older.checkInToken })).toMatchObject({ ok: true });
    expect(await prisma.checkInListRecord.count({ where: { listId, rsvpId: { in: [fresh.id, older.id] } } })).toBe(2);
    const elsewhere = await makeGuest(otherEventId);
    expect(await checkInToListForUser(ownerId, { organisationSlug: orgSlug, eventId, listId, rawInput: elsewhere.scanCode })).toMatchObject({ ok: false, error: "This ticket is not for this event." });
  });

  it("checks in at the PIN station with either, printing only the code", async () => {
    const soon = new Date(Date.now() + 60 * 60 * 1000);
    const stationEventId = await makeEvent("station", { start: soon, pin: true });
    const event = await prisma.event.findUniqueOrThrow({ where: { id: stationEventId } });
    stationCookie.value = createCheckInStationProof(event.id, event.checkInStationSecretVersion);
    const call = async (body: Record<string, unknown>) =>
      (await stationPost(new Request("https://events.example.test/api/check-in/station", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ organisationSlug: orgSlug, eventSlug: event.slug, ...body }) }))).json();

    const fresh = await makeGuest(stationEventId);
    expect(await call({ action: "previewToken", rawInput: fresh.scanCode })).toMatchObject({ ok: true, data: { rsvpId: fresh.id, checkInQrToken: fresh.scanCode, email: fresh.guestEmail } });
    expect(await call({ action: "fastScan", rawInput: fresh.scanCode })).toMatchObject({ ok: true, data: { rsvpId: fresh.id, alreadyCheckedIn: false } });
    expect(await checkedInAt(fresh.id)).not.toBeNull();

    const older = await makeGuest(stationEventId);
    const olderPreview = await call({ action: "previewToken", rawInput: older.checkInToken });
    expect(olderPreview).toMatchObject({ ok: true, data: { rsvpId: older.id, checkInQrToken: older.scanCode } });
    expect(JSON.stringify(olderPreview)).not.toContain(older.checkInToken);
    const olderScan = await call({ action: "fastScan", rawInput: older.checkInToken });
    expect(olderScan).toMatchObject({ ok: true, data: { rsvpId: older.id } });
    expect(JSON.stringify(olderScan)).not.toContain(older.checkInToken);

    // Found by search: no code at all, as before, and never the token.
    const searched = await makeGuest(stationEventId);
    const bySearch = await call({ action: "previewRsvp", rsvpId: searched.id });
    expect(bySearch).toMatchObject({ ok: true, data: { checkInQrToken: null } });
    expect(JSON.stringify(bySearch)).not.toContain(searched.checkInToken);
    expect(JSON.stringify(bySearch)).not.toContain(searched.scanCode);
    // Another event's code is unknown here.
    const elsewhere = await makeGuest(eventId);
    expect(await call({ action: "previewToken", rawInput: elsewhere.scanCode })).toEqual({ ok: false, error: "RSVP not found." });
    stationCookie.value = "";
  });
});

describe("ordinary tickets at an event in a group that takes walk-ins", () => {
  it("are checked in by their code, never treated as a pass or added as a walk-in", async () => {
    // Crew, sponsor staff and speakers hold ordinary tickets at grouped events.
    const group = await prisma.eventGroup.create({
      data: { organisationId, title: "Open day", slug: `open-${suffix}`, startDateTime: new Date(Date.now() - 60 * 60 * 1000), endDateTime: new Date(Date.now() + 24 * 60 * 60 * 1000), timezone: "UTC" },
    });
    const soon = new Date(Date.now() + 60 * 60 * 1000);
    const groupedId = await makeEvent("walk-in", { start: soon, pin: true });
    await prisma.event.update({ where: { id: groupedId }, data: { eventGroupId: group.id, groupRole: EventGroupRole.ACTIVITY, entryMode: EventEntryMode.WALK_IN, stationCanAdmitWalkIns: true } });
    const event = await prisma.event.findUniqueOrThrow({ where: { id: groupedId } });
    const email = `codes-crew-${suffix}@example.test`;
    const crewAtDesk = await prisma.rSVP.create({ data: { eventId: groupedId, attendeeKey: `guest:${email}`, guestEmail: email, guestName: "Desk Crew", isCrew: true, status: RsvpStatus.CONFIRMED } });
    const crewAtStation = await prisma.rSVP.create({ data: { eventId: groupedId, attendeeKey: `guest:2-${email}`, guestEmail: `2-${email}`, guestName: "Station Crew", isCrew: true, status: RsvpStatus.CONFIRMED } });
    const before = await prisma.rSVP.count({ where: { eventId: groupedId } });

    expect(await fastScanForUser(ownerId, desk(groupedId, crewAtDesk.scanCode))).toMatchObject({ ok: true, data: { rsvpId: crewAtDesk.id, alreadyCheckedIn: false, walkIn: null } });
    stationCookie.value = createCheckInStationProof(event.id, event.checkInStationSecretVersion);
    const response = await stationPost(new Request("https://events.example.test/api/check-in/station", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ organisationSlug: orgSlug, eventSlug: event.slug, action: "fastScan", rawInput: crewAtStation.scanCode }) }));
    expect(await response.json()).toMatchObject({ ok: true, data: { rsvpId: crewAtStation.id, alreadyCheckedIn: false } });
    stationCookie.value = "";
    expect(await checkedInAt(crewAtDesk.id)).not.toBeNull();
    expect(await checkedInAt(crewAtStation.id)).not.toBeNull();
    // An unknown check-in code adds nobody.
    expect(await fastScanForUser(ownerId, desk(groupedId, `yyp_t_${"B".repeat(27)}`))).toEqual({ ok: false, error: "No matching ticket found." });
    expect(await prisma.rSVP.count({ where: { eventId: groupedId } })).toBe(before);
    await prisma.rSVP.deleteMany({ where: { eventId: groupedId } });
    await prisma.event.update({ where: { id: groupedId }, data: { eventGroupId: null, groupRole: null, entryMode: EventEntryMode.REGISTRATION_ONLY, stationCanAdmitWalkIns: false } });
    await prisma.eventGroup.delete({ where: { id: group.id } });
  });
});

describe("a check-in code opens and changes nothing", () => {
  it("is not a ticket link: no page data, status, calendar, wallet pass, download, share card, feedback or agenda", async () => {
    const guest = await makeGuest();
    const code = guest.scanCode;
    // Every one of these answers for the ticket token…
    expect(await findTicketCheckIn(guest.checkInToken)).not.toBeNull();
    expect(await ticketWalletContent(guest.checkInToken)).not.toBeNull();
    expect(await loadTicketCalendar(guest.checkInToken, "https://events.example.test")).not.toBeNull();
    expect(await findFeedbackTicket(eventId, guest.checkInToken)).not.toBeNull();
    expect(await resolveAgendaHolder({ kind: "ticket", ticketToken: guest.checkInToken })).not.toBeNull();
    // …and none of them for the code in the QR.
    expect(await findTicketCheckIn(code)).toBeNull();
    expect((await ticketStatus(new Request(`https://events.example.test/api/ticket/${code}/status`), { params: Promise.resolve({ token: code }) })).status).toBe(404);
    expect(await ticketWalletContent(code)).toBeNull();
    expect(await loadTicketCalendar(code, "https://events.example.test")).toBeNull();
    expect(await findFeedbackTicket(eventId, code)).toBeNull();
    expect(await loadAttendeeShareCard(code, true)).toBeNull();
    expect(await resolveAgendaHolder({ kind: "ticket", ticketToken: code })).toBeNull();
    expect(await removeTicketPushDevice(code, { endpoint: "https://push.example.test/abc" })).toMatchObject({ ok: false });
    await expect(downloadTicket(new Request(`https://events.example.test/api/ticket/${code}/download`), { params: Promise.resolve({ token: code }) })).rejects.toThrow("NEXT_NOT_FOUND");
    expect(await prisma.rSVP.findUnique({ where: { checkInToken: code } })).toBeNull();
  });

  it("cannot cancel the registration, with or without an account", async () => {
    const guest = await makeGuest();
    for (const actor of [null, ownerId, outsiderId]) {
      expect(await cancelRsvpForUser(actor, { checkInToken: guest.scanCode })).toEqual({ ok: false, error: "RSVP not found." });
    }
    expect((await prisma.rSVP.findUniqueOrThrow({ where: { id: guest.id } })).status).toBe(RsvpStatus.CONFIRMED);
    // The guest's own link still cancels, as before.
    expect(await cancelRsvpForUser(null, { checkInToken: guest.checkInToken })).toMatchObject({ ok: true });
  });
});

describe("what is shown for scanning holds the check-in code", () => {
  it("draws the code into the downloaded ticket image, never the token in its address", async () => {
    const guest = await makeGuest();
    drawnQr.values.length = 0;
    const response = await downloadTicket(new Request(`https://events.example.test/api/ticket/${guest.checkInToken}/download`), { params: Promise.resolve({ token: guest.checkInToken }) });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/jpeg");
    expect(drawnQr.values).toEqual([guest.scanCode]);
  });

  it("puts the code in the wallet pass barcode", async () => {
    const guest = await makeGuest();
    const content = await ticketWalletContent(guest.checkInToken);
    expect(content?.qrValue).toBe(guest.scanCode);
    expect(JSON.stringify(content)).not.toContain(guest.checkInToken);
  });
});

describe("rosters hold hashes, and never the ticket token", () => {
  it("web offline roster: three hashes and no code at all", async () => {
    const guest = await makeGuest();
    const roster = await downloadOfflineCheckInRosterForUser(ownerId, { organisationSlug: orgSlug, eventId });
    const row = roster.ok ? roster.data!.rows.find((item) => item.rsvpId === guest.id) : undefined;
    expect(row).toMatchObject({ scanCodeHash: sha256(guest.scanCode), ticketTokenHash: sha256(guest.checkInToken), passScanCodeHash: null });
    expect(row).not.toHaveProperty("ticketToken");
    expect(row).not.toHaveProperty("scanCode");
    const serialised = JSON.stringify(roster);
    const all = await prisma.rSVP.findMany({ where: { eventId }, select: { checkInToken: true, scanCode: true } });
    for (const rsvp of all) {
      expect(serialised).not.toContain(rsvp.checkInToken);
      expect(serialised).not.toContain(rsvp.scanCode);
    }
  });

  it("mobile roster and check-in: the code and hashes an earlier app matches, never the ticket token", async () => {
    const login = await mobileLogin(
      new Request("https://yuyu.test/api/mobile/v1/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: `codes-owner-${suffix}@example.test`, password: PASSWORD, deviceName: "Gate phone", platform: "android" }) }),
      { params: Promise.resolve({}) },
    );
    expect(login.status).toBe(200);
    const token = ((await login.json()).data as { accessToken: string }).accessToken;
    const params = { params: Promise.resolve({ orgSlug, eventId }) };
    const guest = await makeGuest();
    const older = await makeGuest();

    const response = await mobileRoster(new Request("https://yuyu.test/x", { headers: { authorization: `Bearer ${token}` } }), params);
    expect(response.status).toBe(200);
    const text = await response.text();
    const rows = (JSON.parse(text) as { data: { rows: Array<Record<string, unknown>> } }).data.rows;
    const row = rows.find((item) => item.rsvpId === guest.id);
    // The deprecated raw field now holds the code; an app that hashes a
    // `yyp_`-shaped scan and looks among pass hashes finds an ordinary ticket.
    expect(row).toMatchObject({
      ticketToken: guest.scanCode,
      scanCodeHash: sha256(guest.scanCode),
      ticketTokenHash: sha256(guest.checkInToken),
      passScanCodeHash: sha256(guest.scanCode),
    });
    expect(row).not.toHaveProperty("passScanCode");
    const all = await prisma.rSVP.findMany({ where: { eventId }, select: { checkInToken: true } });
    for (const rsvp of all) expect(text).not.toContain(rsvp.checkInToken);

    const post = (rawInput: string) =>
      mobileCheckIn(new Request("https://yuyu.test/x", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ rawInput }) }), params);
    for (const [rsvp, rawInput] of [[guest, guest.scanCode], [older, older.checkInToken]] as const) {
      const checkIn = await post(rawInput);
      expect(checkIn.status).toBe(200);
      const body = await checkIn.text();
      expect(JSON.parse(body)).toMatchObject({ ok: true, data: { rsvpId: rsvp.id, alreadyCheckedIn: false } });
      expect(body).not.toContain(rsvp.checkInToken);
      expect(await checkedInAt(rsvp.id)).not.toBeNull();
    }
  });

  it("returns the code with a signed-in registration and on the event page, and nothing to a guest", async () => {
    const freshId = await makeEvent("register", { start: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000) });
    const fresh = await prisma.event.findUniqueOrThrow({ where: { id: freshId }, select: { slug: true } });
    const login = await mobileLogin(
      new Request("https://yuyu.test/api/mobile/v1/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: `codes-owner-${suffix}@example.test`, password: PASSWORD, deviceName: "My phone", platform: "android" }) }),
      { params: Promise.resolve({}) },
    );
    const token = ((await login.json()).data as { accessToken: string }).accessToken;
    const register = (headers: Record<string, string>, body: Record<string, unknown>) =>
      mobileRsvp(new Request("https://yuyu.test/api/mobile/v1/rsvp", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ orgSlug, eventSlug: fresh.slug, answers: {}, ...body }) }), { params: Promise.resolve({}) });

    const mine = await register({ authorization: `Bearer ${token}` }, {});
    expect(mine.status).toBe(200);
    const result = (await mine.json()).data as { rsvpId: string; status: string; ticketToken: string | null; scanCode: string | null };
    const row = await prisma.rSVP.findUniqueOrThrow({ where: { id: result.rsvpId } });
    expect(result).toEqual({ rsvpId: row.id, status: "CONFIRMED", ticketToken: row.checkInToken, scanCode: row.scanCode });

    const page = await mobilePublicEvent(new Request(`https://yuyu.test/api/mobile/v1/public/events/${orgSlug}/${fresh.slug}`, { headers: { authorization: `Bearer ${token}` } }), { params: Promise.resolve({ orgSlug, eventSlug: fresh.slug }) });
    expect(((await page.json()).data as { registration: { myRsvp: unknown } }).registration.myRsvp).toEqual({ rsvpId: row.id, status: "CONFIRMED", ticketToken: row.checkInToken, scanCode: row.scanCode });

    // A guest's ticket goes to their email only: no id, no link and no code in the answer.
    const guest = await register({}, { guestEmail: `codes-app-guest-${suffix}@example.test`, name: "App Guest" });
    expect(guest.status).toBe(200);
    expect((await guest.json()).data).toEqual({ rsvpId: "", status: "CONFIRMED", ticketToken: null, scanCode: null });
  });

  it("gives the owner of a ticket its code to draw, next to their own link", async () => {
    const event = await prisma.event.findUniqueOrThrow({ where: { id: otherEventId }, select: { id: true } });
    const mine = await prisma.rSVP.create({ data: { eventId: event.id, userId: ownerId, attendeeKey: `user:${ownerId}`, status: RsvpStatus.CONFIRMED } });
    const login = await mobileLogin(
      new Request("https://yuyu.test/api/mobile/v1/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: `codes-owner-${suffix}@example.test`, password: PASSWORD, deviceName: "My phone", platform: "android" }) }),
      { params: Promise.resolve({}) },
    );
    const token = ((await login.json()).data as { accessToken: string }).accessToken;
    const response = await mobileRegistrations(new Request("https://yuyu.test/api/mobile/v1/me/registrations", { headers: { authorization: `Bearer ${token}` } }), { params: Promise.resolve({}) });
    expect(response.status).toBe(200);
    const data = (await response.json()).data as { upcoming: Array<{ rsvpId: string; ticketToken: string | null; scanCode: string | null }> };
    expect(data.upcoming.find((item) => item.rsvpId === mine.id)).toMatchObject({ ticketToken: mine.checkInToken, scanCode: mine.scanCode });
  });
});
