import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EventGroupRole, EventPrivacyType, EventStatus, RsvpStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import { buildAccountDataExport, loadAccountExportSource } from "@/lib/accountDataExport";
import { generateScanCode, generateViewToken } from "@/lib/passTokens";
import { deleteAccountNow } from "@/lib/core/accountDeletion";
import { ANONYMISED_NAME } from "@/lib/personalData/placeholder";

/*
 * Personal data export and event-group bookings (Y-100): a booking made
 * signed out belongs in the export of its contact (verified email); a booking
 * an account made belongs to that account, which sees what it submitted, not
 * what the contact did afterwards through the manage link, and never in the
 * contact's export or account deletion (its people may be someone else's
 * children).
 */
const suffix = randomUUID().replaceAll("-", "").slice(0, 16);
const ids = { org: "", contact: "", booker: "", eventId: "", activityId: "", otherEventId: "" };
const contactEmail = `contact-${suffix}@example.test`;
let groupId = "";
let otherGroupId = "";

async function booking(opts: { userId: string | null; contactEmail: string; name: string; other?: boolean }) {
  const eventGroupId = opts.other ? otherGroupId : groupId;
  const created = await prisma.passBooking.create({ data: { eventGroupId, contactName: opts.name, contactEmail: opts.contactEmail, userId: opts.userId, manageTokenHash: `export-${randomUUID()}` } });
  const pass = await prisma.pass.create({ data: { bookingId: created.id, eventGroupId, name: opts.name, scanCode: generateScanCode(), viewToken: generateViewToken() } });
  await prisma.rSVP.create({ data: { eventId: opts.other ? ids.otherEventId : ids.eventId, passId: pass.id, attendeeKey: `pass:${pass.id}`, guestName: opts.name, guestEmail: opts.contactEmail, status: RsvpStatus.CONFIRMED, checkedInAt: new Date("2030-05-01T09:30:00.000Z") } });
  // An upcoming place not checked in yet: account deletion would cancel it.
  if (!opts.other) await prisma.rSVP.create({ data: { eventId: ids.activityId, passId: pass.id, attendeeKey: `pass:${pass.id}`, guestName: opts.name, guestEmail: opts.contactEmail, status: RsvpStatus.CONFIRMED } });
  return created;
}

beforeAll(async () => {
  const contact = await prisma.user.create({ data: { email: contactEmail, name: "Contact Person", emailVerified: new Date() } });
  const booker = await prisma.user.create({ data: { email: `booker-${suffix}@example.test`, name: "Booker", emailVerified: new Date() } });
  ids.contact = contact.id;
  ids.booker = booker.id;
  const org = await prisma.organisation.create({ data: { name: "Export bookings", slug: `export-bookings-${suffix}` } });
  ids.org = org.id;
  const group = await prisma.eventGroup.create({ data: { organisationId: org.id, title: "Export fest", slug: `export-fest-${suffix}`, startDateTime: new Date("2030-05-01T00:00:00Z"), endDateTime: new Date("2030-05-02T00:00:00Z"), timezone: "UTC", isPublished: true } });
  groupId = group.id;
  ids.eventId = (await prisma.event.create({
    data: { organisationId: org.id, title: "Main hall", slug: `main-hall-${suffix}`, startDateTime: new Date("2030-05-01T09:00:00Z"), endDateTime: new Date("2030-05-01T18:00:00Z"), timezone: "UTC", status: EventStatus.PUBLISHED, privacyType: EventPrivacyType.PUBLIC, eventGroupId: group.id, groupRole: EventGroupRole.MAIN_ENTRY },
  })).id;
  ids.activityId = (await prisma.event.create({
    data: { organisationId: org.id, title: "Workshop", slug: `workshop-${suffix}`, startDateTime: new Date("2030-05-01T11:00:00Z"), endDateTime: new Date("2030-05-01T12:00:00Z"), timezone: "UTC", status: EventStatus.PUBLISHED, privacyType: EventPrivacyType.PUBLIC, eventGroupId: group.id, groupRole: EventGroupRole.ACTIVITY },
  })).id;
  const otherGroup = await prisma.eventGroup.create({ data: { organisationId: org.id, title: "Export fair", slug: `export-fair-${suffix}`, startDateTime: new Date("2030-05-01T00:00:00Z"), endDateTime: new Date("2030-05-02T00:00:00Z"), timezone: "UTC", isPublished: true } });
  otherGroupId = otherGroup.id;
  ids.otherEventId = (await prisma.event.create({
    data: { organisationId: org.id, title: "Main hall", slug: `main-hall-2-${suffix}`, startDateTime: new Date("2030-05-01T09:00:00Z"), endDateTime: new Date("2030-05-01T18:00:00Z"), timezone: "UTC", status: EventStatus.PUBLISHED, privacyType: EventPrivacyType.PUBLIC, eventGroupId: otherGroup.id, groupRole: EventGroupRole.MAIN_ENTRY },
  })).id;
  // The booker, signed in, registered their own family under the contact's email.
  await booking({ userId: booker.id, contactEmail, name: "Booker Family" });
  // Someone signed out registered with the contact's email: the contact's booking.
  await booking({ userId: null, contactEmail, name: "Contact Family", other: true });
});

afterAll(async () => {
  if (ids.org) {
    await prisma.rSVP.deleteMany({ where: { event: { organisationId: ids.org } } });
    await prisma.organisation.delete({ where: { id: ids.org } });
  }
  await prisma.user.deleteMany({ where: { id: { in: [ids.contact, ids.booker].filter(Boolean) } } });
  await prisma.$disconnect();
});

describe("account export of event-group bookings", () => {
  it("includes a booking made signed out in the export of its contact, with its events", async () => {
    const exported = buildAccountDataExport((await loadAccountExportSource(ids.contact))!);
    expect(exported.eventGroupBookings).toHaveLength(1);
    expect(exported.eventGroupBookings[0]).toMatchObject({ contactEmail, contactIsYou: true, people: [{ name: "Contact Family", events: [{ event: "Main hall", status: "CONFIRMED", checkedInAt: "2030-05-01T09:30:00.000Z" }] }] });
  });

  it("leaves another account's booking out of the contact's export, whatever contact it names", async () => {
    const exported = buildAccountDataExport((await loadAccountExportSource(ids.contact))!);
    expect(JSON.stringify(exported.eventGroupBookings)).not.toContain("Booker Family");
  });

  it("shows the booker what they submitted, without the contact's later statuses and check-ins", async () => {
    const exported = buildAccountDataExport((await loadAccountExportSource(ids.booker))!);
    expect(exported.eventGroupBookings).toHaveLength(1);
    expect(exported.eventGroupBookings[0]).toMatchObject({ contactEmail, contactIsYou: false, people: [{ name: "Booker Family", events: [] }] });
    expect(JSON.stringify(exported.eventGroupBookings)).not.toContain("2030-05-01T09:30:00.000Z");
  });

  it("deleting the contact's account anonymises their own booking and leaves the booker's alone", async () => {
    await prisma.user.update({ where: { id: ids.contact }, data: { deleteRequestedAt: new Date(Date.now() - 60_000), deleteScheduledAt: new Date(Date.now() - 1000) } });
    await expect(deleteAccountNow(ids.contact)).resolves.toMatchObject({ status: "deleted", bookingsAnonymised: 1 });
    const bookings = await prisma.passBooking.findMany({ where: { eventGroupId: { in: [groupId, otherGroupId] } }, include: { passes: { select: { name: true } } } });
    expect(bookings.find((row) => row.userId === ids.booker)).toMatchObject({ contactEmail, dataRemovedAt: null, passes: [{ name: "Booker Family" }] });
    expect(bookings.find((row) => row.userId === null)).toMatchObject({ contactName: ANONYMISED_NAME, passes: [{ name: ANONYMISED_NAME }] });
    // The booker's registrations carry the contact's address too, and keep their name, address and status: the checked-in one and the upcoming one alike.
    const bookerBooking = bookings.find((row) => row.userId === ids.booker)!;
    const bookerRsvps = await prisma.rSVP.findMany({ where: { pass: { bookingId: bookerBooking.id } }, orderBy: { eventId: "asc" } });
    expect(bookerRsvps).toHaveLength(2);
    for (const rsvp of bookerRsvps) expect(rsvp).toMatchObject({ guestName: "Booker Family", guestEmail: contactEmail, status: RsvpStatus.CONFIRMED });
    expect(bookerRsvps.some((rsvp) => rsvp.checkedInAt === null)).toBe(true);
    // The contact's own signed-out booking is anonymised with its registration.
    const contactRsvp = await prisma.rSVP.findFirstOrThrow({ where: { eventId: ids.otherEventId } });
    expect(contactRsvp.guestName).toBe(ANONYMISED_NAME);
  });
});
