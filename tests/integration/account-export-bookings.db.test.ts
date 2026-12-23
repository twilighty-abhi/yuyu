import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EventGroupRole, EventPrivacyType, EventStatus, RsvpStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import { buildAccountDataExport, loadAccountExportSource } from "@/lib/accountDataExport";
import { generateScanCode, generateViewToken } from "@/lib/passTokens";

/*
 * Personal data export and event-group bookings (Y-100): a booking belongs in
 * the export of its contact (verified email), and the person who booked it
 * for someone else's email sees what they submitted, not what the contact
 * did afterwards through the manage link.
 */
const suffix = randomUUID().replaceAll("-", "").slice(0, 16);
const ids = { org: "", contact: "", booker: "", eventId: "" };
const contactEmail = `contact-${suffix}@example.test`;
let groupId = "";

async function booking(opts: { userId: string; contactEmail: string; name: string }) {
  const created = await prisma.passBooking.create({ data: { eventGroupId: groupId, contactName: opts.name, contactEmail: opts.contactEmail, userId: opts.userId, manageTokenHash: `export-${randomUUID()}` } });
  const pass = await prisma.pass.create({ data: { bookingId: created.id, eventGroupId: groupId, name: opts.name, scanCode: generateScanCode(), viewToken: generateViewToken() } });
  await prisma.rSVP.create({ data: { eventId: ids.eventId, passId: pass.id, attendeeKey: `pass:${pass.id}`, guestName: opts.name, guestEmail: opts.contactEmail, status: RsvpStatus.CONFIRMED, checkedInAt: new Date("2030-05-01T09:30:00.000Z") } });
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
  // The booker registered the contact's family under the contact's email.
  await booking({ userId: booker.id, contactEmail, name: "Contact Family" });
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
  it("includes a booking in the export of its contact, with its events", async () => {
    const exported = buildAccountDataExport((await loadAccountExportSource(ids.contact))!);
    expect(exported.eventGroupBookings).toHaveLength(1);
    expect(exported.eventGroupBookings[0]).toMatchObject({ contactEmail, contactIsYou: true, people: [{ name: "Contact Family", events: [{ event: "Main hall", status: "CONFIRMED", checkedInAt: "2030-05-01T09:30:00.000Z" }] }] });
  });

  it("shows the booker what they submitted, without the contact's later statuses and check-ins", async () => {
    const exported = buildAccountDataExport((await loadAccountExportSource(ids.booker))!);
    expect(exported.eventGroupBookings).toHaveLength(1);
    expect(exported.eventGroupBookings[0]).toMatchObject({ contactEmail, contactIsYou: false, people: [{ name: "Contact Family", events: [] }] });
    expect(JSON.stringify(exported.eventGroupBookings)).not.toContain("2030-05-01T09:30:00.000Z");
  });
});
