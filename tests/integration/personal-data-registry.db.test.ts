import { randomBytes, randomUUID } from "node:crypto";
import { EventGroupRole, EventPrivacyType, EventStatus, OutboxStatus, RegistrationFieldType, RsvpStatus } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { buildAccountDataExport, loadAccountExportSource } from "@/lib/accountDataExport";
import { ANONYMISED_NAME, anonymisedEmail, isAnonymisedEmail } from "@/lib/personalData/anonymise";
import { anonymiseBookings, anonymiseRegistrations, countRetention, deleteForUser } from "@/lib/personalData/run";
import { setTeamStatusTx } from "@/lib/teamUnits";

/*
 * The personal data registry's handlers on PostgreSQL (docs/PERSONAL_DATA.md):
 * anonymising registrations and event-group bookings keeps the rows (status,
 * check-ins, counts) and drops the person, touches nobody else, satisfies
 * every CHECK and unique index, and is idempotent; account deletion removes
 * the email-keyed rows of that account only; the cascade and set-null rules
 * the registry records hold on a real delete.
 */

const suffix = randomUUID().replaceAll("-", "").slice(0, 16);
const adaEmail = `ada-${suffix}@example.test`;
const bobEmail = `bob-${suffix}@example.test`;
const ids = { org: "", ada: "", bob: "", staff: "", event: "", crewEvent: "", series: "", group: "", groupEvent: "" };
const outboxIds: string[] = [];
const token = () => randomBytes(24).toString("base64url");
const at = (iso: string) => new Date(iso);

async function makeEvent(slug: string, extra: Record<string, unknown> = {}) {
  return prisma.event.create({
    data: {
      organisationId: ids.org,
      title: `Event ${slug}`,
      slug: `${slug}-${suffix}`,
      startDateTime: at("2026-03-01T09:00:00.000Z"),
      endDateTime: at("2026-03-02T17:00:00.000Z"),
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      page: { create: { isPublished: true } },
      ...extra,
    },
  });
}

beforeAll(async () => {
  const [ada, bob, staff] = await Promise.all([
    prisma.user.create({ data: { email: adaEmail, name: "Ada Example", emailVerified: new Date() } }),
    prisma.user.create({ data: { email: bobEmail, name: "Bob Example", emailVerified: new Date() } }),
    prisma.user.create({ data: { email: `staff-${suffix}@example.test`, name: "Door Staff" } }),
  ]);
  Object.assign(ids, { ada: ada.id, bob: bob.id, staff: staff.id });
  ids.org = (await prisma.organisation.create({ data: { name: "Registry tests", slug: `registry-${suffix}` } })).id;
  ids.event = (await makeEvent("meetup", { dailyCheckIn: true, allowChildren: true })).id;
  ids.crewEvent = (await makeEvent("crewed")).id;
  ids.series = (await prisma.eventSeries.create({ data: { organisationId: ids.org, title: "Weekly", slug: `weekly-${suffix}`, recurrenceRule: "FREQ=WEEKLY", timezone: "UTC" } })).id;
  ids.group = (await prisma.eventGroup.create({
    data: { organisationId: ids.org, title: "Family day", slug: `family-${suffix}`, startDateTime: at("2026-04-01T08:00:00.000Z"), endDateTime: at("2026-04-01T18:00:00.000Z"), timezone: "UTC", isPublished: true, collectMinorDetails: true },
  })).id;
  ids.groupEvent = (await makeEvent("family-hall", { eventGroupId: ids.group, groupRole: EventGroupRole.MAIN_ENTRY })).id;
});

afterAll(async () => {
  if (ids.org) {
    await prisma.rSVP.deleteMany({ where: { OR: [{ event: { organisationId: ids.org } }, { eventInstance: { series: { organisationId: ids.org } } }] } });
    await prisma.event.updateMany({ where: { organisationId: ids.org }, data: { eventGroupId: null, groupRole: null } });
    await prisma.auditEvent.deleteMany({ where: { organisationId: ids.org } });
    await prisma.organisation.delete({ where: { id: ids.org } });
  }
  await prisma.outboxMessage.deleteMany({ where: { id: { in: outboxIds } } });
  await prisma.verificationToken.deleteMany({ where: { identifier: { contains: suffix } } });
  await prisma.verificationToken.deleteMany({ where: { identifier: { in: [ids.ada, ids.bob].flatMap((id) => [`mfa:${id}`, `email-verification:${id}`]) } } });
  await prisma.user.deleteMany({ where: { id: { in: [ids.ada, ids.bob, ids.staff].filter(Boolean) } } });
  await prisma.$disconnect();
});

describe("anonymising registrations", () => {
  let adaRsvp = "";
  let childRsvp = "";
  let crewRsvp = "";
  let bobRsvp = "";
  let responseId = "";

  beforeAll(async () => {
    const field = await prisma.eventRegistrationField.create({
      data: { form: { create: { eventId: ids.event } }, key: `company_${suffix}`, label: "Company", type: RegistrationFieldType.TEXT },
    });
    const ada = await prisma.rSVP.create({
      data: { eventId: ids.event, userId: ids.ada, attendeeKey: `user:${ids.ada}`, status: RsvpStatus.CONFIRMED, checkedInAt: at("2026-03-01T09:30:00.000Z"), answers: { create: [{ fieldId: field.id, valueText: "Analytical Engines" }] } },
    });
    adaRsvp = ada.id;
    childRsvp = (await prisma.rSVP.create({
      data: {
        eventId: ids.event, attendeeKey: `child:${ada.id}:1`, guardianRsvpId: ada.id, guestName: "Kim Example", guestEmail: adaEmail,
        guardianName: "Ada Example", guardianEmail: adaEmail, guardianConsentAt: at("2026-02-01T10:00:00.000Z"), guardianConsentVersion: "2027-01-1", status: RsvpStatus.CONFIRMED,
      },
    })).id;
    bobRsvp = (await prisma.rSVP.create({
      data: { eventId: ids.event, userId: ids.bob, attendeeKey: `user:${ids.bob}`, status: RsvpStatus.CONFIRMED, answers: { create: [{ fieldId: field.id, valueText: "Difference Ltd" }] } },
    })).id;
    crewRsvp = (await prisma.rSVP.create({
      data: { eventId: ids.crewEvent, attendeeKey: `guest:${adaEmail}`, guestName: "Ada Example", guestEmail: adaEmail, isCrew: true, status: RsvpStatus.CONFIRMED },
    })).id;
    await prisma.eventCrewMember.create({
      data: { eventId: ids.crewEvent, rsvpId: crewRsvp, name: "Ada Example", email: adaEmail, foodPreference: "Vegetarian", role: "Logistics lead", bio: "Builds engines.", linkedinUrl: "https://www.linkedin.com/in/example" },
    });
    await prisma.attendanceCheck.create({ data: { rsvpId: ada.id, eventId: ids.event, tokenHash: randomBytes(32).toString("hex"), sentAt: at("2026-02-20T10:00:00.000Z"), response: "ATTENDING", respondedAt: at("2026-02-21T10:00:00.000Z"), note: "See you there" } });
    await prisma.teamSeekerProfile.create({ data: { rsvpId: ada.id, headline: "Engine builder", skills: ["maths"] } });
    const team = await prisma.team.create({ data: { eventId: ids.event, name: "Engines", nameKey: `engines-${suffix}`, status: RsvpStatus.CONFIRMED, joinToken: token(), manageTokenHash: randomBytes(32).toString("hex") } });
    await prisma.teamJoinRequest.create({ data: { teamId: team.id, rsvpId: ada.id, direction: "REQUEST" } });
    await prisma.submissionLink.create({ data: { rsvpId: ada.id, tokenHash: randomBytes(32).toString("hex") } });
    const feedbackField = await prisma.eventFeedbackField.create({ data: { form: { create: { eventId: ids.event, isOpen: true, certificateEnabled: true } }, key: "comments", label: "Comments", type: RegistrationFieldType.TEXTAREA } });
    const response = await prisma.eventFeedbackResponse.create({
      data: {
        formId: feedbackField.formId, rsvpId: ada.id, certificateToken: token(), certificateTemplate: { name: "Ada Example" },
        answers: {
          create: [
            { fieldId: feedbackField.id, fieldKey: "comments", fieldLabel: "Comments", fieldType: RegistrationFieldType.TEXTAREA, valueText: "Great day" },
            { fieldKey: "contact_email", fieldLabel: "Email for follow-up", fieldType: RegistrationFieldType.EMAIL, valueText: adaEmail },
            { fieldKey: "contact_phone", fieldLabel: "Phone", fieldType: RegistrationFieldType.PHONE, valueText: "+447700900123" },
          ],
        },
      },
    });
    responseId = response.id;
    await prisma.rsvpDayCheckIn.create({ data: { eventId: ids.event, rsvpId: ada.id, day: at("2026-03-01T00:00:00.000Z"), checkedInAt: at("2026-03-01T09:30:00.000Z"), actorUserId: ids.staff, source: "online" } });
    await prisma.checkInEvent.create({ data: { rsvpId: ada.id, actorUserId: ids.staff, action: "CHECKED_IN", source: "online" } });
  });

  it("drops the person and keeps the registration, check-ins and counts", async () => {
    const counts = await prisma.$transaction((tx) => anonymiseRegistrations(tx, [adaRsvp, crewRsvp]));
    // The child is included because its registration holds the parent's details.
    expect(counts).toMatchObject({ RSVP: 3, RsvpAnswer: 1, AttendanceCheck: 1, TeamSeekerProfile: 1, TeamJoinRequest: 1, SubmissionLink: 1, EventFeedbackResponse: 1, EventCrewMember: 1 });

    const ada = await prisma.rSVP.findUniqueOrThrow({ where: { id: adaRsvp } });
    expect(ada).toMatchObject({ userId: null, guestName: ANONYMISED_NAME, guestEmail: anonymisedEmail(adaRsvp), attendeeKey: `removed:${adaRsvp}`, status: RsvpStatus.CONFIRMED, checkedInAt: at("2026-03-01T09:30:00.000Z") });
    expect(isAnonymisedEmail(ada.guestEmail)).toBe(true);

    const child = await prisma.rSVP.findUniqueOrThrow({ where: { id: childRsvp } });
    expect(child).toMatchObject({ guestName: ANONYMISED_NAME, guestEmail: anonymisedEmail(childRsvp), attendeeKey: `child:${adaRsvp}:1`, guardianRsvpId: adaRsvp, guardianName: ANONYMISED_NAME, guardianEmail: anonymisedEmail(childRsvp), guardianConsentVersion: "2027-01-1" });

    const crew = await prisma.eventCrewMember.findUniqueOrThrow({ where: { rsvpId: crewRsvp } });
    expect(crew).toMatchObject({ name: ANONYMISED_NAME, email: anonymisedEmail(crew.id), foodPreference: "", bio: "", linkedinUrl: null, photoUrl: null, showOnPage: false, role: "Logistics lead" });
    expect(await prisma.rSVP.findUniqueOrThrow({ where: { id: crewRsvp } })).toMatchObject({ isCrew: true, attendeeKey: `removed:${crewRsvp}` });

    expect(await prisma.rsvpAnswer.count({ where: { rsvpId: adaRsvp } })).toBe(0);
    expect(await prisma.attendanceCheck.count({ where: { rsvpId: adaRsvp } })).toBe(0);
    expect(await prisma.teamSeekerProfile.count({ where: { rsvpId: adaRsvp } })).toBe(0);
    expect(await prisma.teamJoinRequest.count({ where: { rsvpId: adaRsvp } })).toBe(0);
    expect(await prisma.submissionLink.count({ where: { rsvpId: adaRsvp } })).toBe(0);

    const response = await prisma.eventFeedbackResponse.findUniqueOrThrow({ where: { id: responseId }, include: { answers: true } });
    expect(response).toMatchObject({ rsvpId: null, certificateToken: null, certificateTemplate: null });
    // Email and phone answers would still name the person; free text stays with the anonymous response.
    expect(response.answers.map((answer) => [answer.fieldType, answer.valueText])).toEqual([[RegistrationFieldType.TEXTAREA, "Great day"]]);

    expect(await prisma.rsvpDayCheckIn.count({ where: { rsvpId: adaRsvp } })).toBe(1);
    expect(await prisma.checkInEvent.count({ where: { rsvpId: adaRsvp } })).toBe(1);
    expect(await prisma.rSVP.count({ where: { eventId: ids.event } })).toBe(3);
  });

  it("leaves other people's registrations alone", async () => {
    const bob = await prisma.rSVP.findUniqueOrThrow({ where: { id: bobRsvp }, include: { answers: true } });
    expect(bob).toMatchObject({ userId: ids.bob, attendeeKey: `user:${ids.bob}`, guestName: null });
    expect(bob.answers).toHaveLength(1);
  });

  it("is idempotent", async () => {
    const before = await prisma.rSVP.findMany({ where: { id: { in: [adaRsvp, childRsvp, crewRsvp] } }, orderBy: { id: "asc" } });
    const counts = await prisma.$transaction((tx) => anonymiseRegistrations(tx, [adaRsvp, crewRsvp]));
    expect(counts).toMatchObject({ RsvpAnswer: 0, AttendanceCheck: 0, EventFeedbackResponse: 0 });
    expect(await prisma.rSVP.findMany({ where: { id: { in: [adaRsvp, childRsvp, crewRsvp] } }, orderBy: { id: "asc" } })).toEqual(before);
  });

  it("frees the dedupe key, so the person can register again, and leaves the export", async () => {
    const again = await prisma.rSVP.create({ data: { eventId: ids.event, userId: ids.ada, attendeeKey: `user:${ids.ada}`, status: RsvpStatus.CONFIRMED } });
    const exported = buildAccountDataExport((await loadAccountExportSource(ids.ada))!);
    expect(exported.registrations).toHaveLength(1);
    expect(exported.feedback).toHaveLength(0);
    await prisma.rSVP.delete({ where: { id: again.id } });
  });

  it("does nothing for an empty list", async () => {
    expect(await anonymiseRegistrations(prisma, [])).toEqual({});
  });
});

describe("anonymising event-group bookings", () => {
  let bookingId = "";
  let otherBookingId = "";

  async function seedBooking(userId: string, contactEmail: string, contactName: string) {
    const [bookingField, personField] = await Promise.all([
      prisma.eventGroupField.create({ data: { groupId: ids.group, key: `phone_${randomUUID().slice(0, 8)}`, label: "Phone", type: RegistrationFieldType.TEXT, askPer: "BOOKING" } }),
      prisma.eventGroupField.create({ data: { groupId: ids.group, key: `needs_${randomUUID().slice(0, 8)}`, label: "Access needs", type: RegistrationFieldType.TEXT, askPer: "PERSON" } }),
    ]);
    const booking = await prisma.passBooking.create({
      data: { eventGroupId: ids.group, contactName, contactEmail, userId, manageTokenHash: randomBytes(32).toString("hex"), guardianConsentAt: at("2026-03-20T10:00:00.000Z"), consentTextVersion: "2026-12-1", answers: { create: [{ fieldId: bookingField.id, valueText: "+447700900999" }] } },
    });
    for (const [index, person] of [{ name: contactName, isMinor: false }, { name: "Kim Child", isMinor: true }].entries()) {
      const pass = await prisma.pass.create({
        data: {
          bookingId: booking.id, eventGroupId: ids.group, name: person.name, isMinor: person.isMinor, isChild: person.isMinor, age: person.isMinor ? 9 : null,
          guardianName: person.isMinor ? contactName : null, guardianPhone: person.isMinor ? "+447700900123" : null,
          scanCode: `yyp_${token()}`, viewToken: token(), sortOrder: index,
          answers: { create: [{ bookingId: booking.id, fieldId: personField.id, valueText: "Step-free access" }] },
        },
      });
      await prisma.rSVP.create({ data: { eventId: ids.groupEvent, passId: pass.id, attendeeKey: `pass:${pass.id}`, guestEmail: contactEmail, guestName: person.name, status: RsvpStatus.CONFIRMED, checkedInAt: at("2026-04-01T09:30:00.000Z") } });
    }
    return booking.id;
  }

  beforeAll(async () => {
    bookingId = await seedBooking(ids.ada, adaEmail, "Ada Example");
    otherBookingId = await seedBooking(ids.bob, bobEmail, "Bob Example");
  });

  it("drops the contact, the people and the answers, and keeps passes and registrations", async () => {
    const now = at("2026-05-01T12:00:00.000Z");
    const counts = await prisma.$transaction((tx) => anonymiseBookings(tx, [bookingId], now));
    expect(counts).toMatchObject({ PassBooking: 1, Pass: 2, PassAnswer: 3, RSVP: 2 });

    const booking = await prisma.passBooking.findUniqueOrThrow({ where: { id: bookingId }, include: { passes: { include: { rsvps: true } } } });
    expect(booking).toMatchObject({ contactName: ANONYMISED_NAME, contactEmail: anonymisedEmail(bookingId), userId: null, guardianConsentAt: null, consentTextVersion: null, dataRemovedAt: now });
    expect(booking.passes).toHaveLength(2);
    for (const pass of booking.passes) {
      expect(pass).toMatchObject({ name: ANONYMISED_NAME, isMinor: false, age: null, guardianName: null, guardianPhone: null });
      expect(pass.rsvps).toHaveLength(1);
      expect(pass.rsvps[0]).toMatchObject({ guestName: ANONYMISED_NAME, guestEmail: anonymisedEmail(pass.rsvps[0].id), attendeeKey: `pass:${pass.id}`, status: RsvpStatus.CONFIRMED, checkedInAt: at("2026-04-01T09:30:00.000Z") });
    }
    expect(await prisma.passAnswer.count({ where: { bookingId } })).toBe(0);
  });

  it("leaves other bookings alone and is idempotent", async () => {
    expect(await prisma.passBooking.findUniqueOrThrow({ where: { id: otherBookingId } })).toMatchObject({ contactName: "Bob Example", contactEmail: bobEmail, userId: ids.bob });
    expect(await prisma.passAnswer.count({ where: { bookingId: otherBookingId } })).toBe(3);
    const later = at("2026-06-01T12:00:00.000Z");
    await prisma.$transaction((tx) => anonymiseBookings(tx, [bookingId], later));
    // The first removal time is kept.
    expect((await prisma.passBooking.findUniqueOrThrow({ where: { id: bookingId } })).dataRemovedAt).toEqual(at("2026-05-01T12:00:00.000Z"));
  });

  it("removes the booking from the person's export and from the group's retention counts", async () => {
    const exported = buildAccountDataExport((await loadAccountExportSource(ids.ada))!);
    expect(exported.eventGroupBookings).toHaveLength(0);
    // Only Bob's booking still holds guardian details, consent and answers.
    expect(await countRetention(prisma, { kind: "eventGroup", groupId: ids.group })).toEqual({ guardianDetails: 1, consents: 1, answers: 3 });
  });
});

describe("anonymising registrations deletes their queued and sent email", () => {
  const carolEmail = `carol-${suffix}@example.test`;
  const daveEmail = `dave-${suffix}@example.test`;
  const rows: Record<string, string> = {};
  // Kept apart from `outboxIds`, which the account deletion test below counts.
  const mailIds: string[] = [];

  afterAll(async () => {
    await prisma.outboxMessage.deleteMany({ where: { id: { in: mailIds } } });
  });

  beforeAll(async () => {
    const otherEvent = await makeEvent("outbox-other");
    const team = await prisma.team.create({ data: { eventId: ids.crewEvent, name: "Mail team", nameKey: `mail-team-${suffix}`, status: RsvpStatus.CONFIRMED, joinToken: token(), manageTokenHash: randomBytes(32).toString("hex") } });
    const carol = await prisma.rSVP.create({ data: { eventId: ids.crewEvent, teamId: team.id, attendeeKey: `guest:${carolEmail}`, guestName: "Carol Example", guestEmail: carolEmail, status: RsvpStatus.CONFIRMED } });
    const dave = await prisma.rSVP.create({ data: { eventId: ids.crewEvent, attendeeKey: `guest:${daveEmail}`, guestName: "Dave Example", guestEmail: daveEmail, status: RsvpStatus.CONFIRMED } });
    rows.carol = carol.id;
    const queue = async (name: string, kind: string, payload: unknown, extra: Record<string, unknown> = {}) => {
      const row = await prisma.outboxMessage.create({ data: { kind, payload: payload as never, ...extra } });
      mailIds.push(row.id);
      rows[name] = row.id;
    };
    // Carol's: by registration, ticket, a family email listing her ticket, and her address with the event or team.
    await queue("broadcast", "event-broadcast", { to: carolEmail, broadcastId: `b-${suffix}`, rsvpId: carol.id });
    await queue("ticket", "rsvp-confirmation", { to: carolEmail, eventTitle: "Event", status: "CONFIRMED", checkInToken: carol.checkInToken }, { status: OutboxStatus.SENT, sentAt: new Date() });
    await queue("family", "rsvp-status", { to: daveEmail, eventTitle: "Event", approved: true, children: [carol.checkInToken] });
    await queue("results", "results-published", { to: carolEmail.toUpperCase(), eventId: ids.crewEvent }, { status: OutboxStatus.FAILED });
    await queue("teamLink", "team-created", { to: carolEmail, teamId: team.id, manageToken: token() });
    // The team decline notice, queued by the real path (it carries no ticket token).
    await prisma.$transaction((tx) => setTeamStatusTx(tx, { teamId: team.id, eventId: ids.crewEvent, eventTitle: "Event", from: [RsvpStatus.CONFIRMED], to: RsvpStatus.REJECTED }));
    const decline = await prisma.outboxMessage.findFirstOrThrow({ where: { kind: "rsvp-status", payload: { path: ["to"], equals: carolEmail } } });
    expect(decline.payload).toMatchObject({ approved: false, rsvpId: carol.id, eventId: ids.crewEvent });
    expect(decline.organisationId).toBe(ids.org);
    mailIds.push(decline.id);
    rows.decline = decline.id;
    // Kept: another person's, another event's, account mail, one being sent right now, and payloads of other shapes.
    await queue("daveBroadcast", "event-broadcast", { to: daveEmail, broadcastId: `b-${suffix}`, rsvpId: dave.id });
    await queue("otherEvent", "results-published", { to: carolEmail, eventId: otherEvent.id });
    await queue("reset", "password-reset", { to: carolEmail, resetUrl: "https://events.test/reset", expiresAt: new Date().toISOString() });
    await queue("sending", "event-broadcast", { to: carolEmail, broadcastId: `b2-${suffix}`, rsvpId: carol.id }, { status: OutboxStatus.PROCESSING, lockedAt: new Date() });
    await queue("arrayPayload", "unknown-kind", [carolEmail]);
    await queue("textPayload", "unknown-kind", carolEmail);
    await queue("objectChildren", "rsvp-status", { to: daveEmail, children: { token: carol.checkInToken } });
    // Staff mail the same address got about the event, and a row of another organisation.
    await queue("staffTest", "event-broadcast-test", { to: carolEmail, eventId: ids.crewEvent, subject: "x", body: "<p>x</p>" });
    await queue("staffCrew", "crew-removed-notice", { to: carolEmail, userId: ids.staff, organisationId: ids.org, eventId: ids.crewEvent, role: "Helper" });
    await queue("otherOrganisation", "event-broadcast", { to: carolEmail, broadcastId: `b3-${suffix}`, rsvpId: carol.id }, { organisationId: `other-org-${suffix}` });
  });

  it("deletes the messages about the registrations, pending or not, and nothing else", async () => {
    const counts = await prisma.$transaction((tx) => anonymiseRegistrations(tx, [rows.carol!]));
    expect(counts.OutboxMessage).toBe(6);
    const left = new Set((await prisma.outboxMessage.findMany({ where: { id: { in: Object.values(rows) } }, select: { id: true } })).map((row) => row.id));
    for (const name of ["broadcast", "ticket", "family", "results", "teamLink", "decline"]) expect(left.has(rows[name]!), name).toBe(false);
    for (const name of ["daveBroadcast", "otherEvent", "reset", "sending", "arrayPayload", "textPayload", "objectChildren", "staffTest", "staffCrew", "otherOrganisation"]) expect(left.has(rows[name]!), name).toBe(true);
    // Run again (the address is gone now): nothing more, no error.
    expect((await prisma.$transaction((tx) => anonymiseRegistrations(tx, [rows.carol!]))).OutboxMessage).toBe(0);
  });

  it("deletes an anonymised booking's booking email, but not another booking's", async () => {
    const booking = await prisma.passBooking.create({ data: { eventGroupId: ids.group, contactName: "Erin Example", contactEmail: `erin-${suffix}@example.test`, manageTokenHash: randomBytes(32).toString("hex") } });
    const other = await prisma.passBooking.create({ data: { eventGroupId: ids.group, contactName: "Finn Example", contactEmail: `finn-${suffix}@example.test`, manageTokenHash: randomBytes(32).toString("hex") } });
    for (const [index, item] of [booking, other].entries()) {
      const pass = await prisma.pass.create({ data: { bookingId: item.id, eventGroupId: ids.group, name: item.contactName, scanCode: `yyp_${token()}`, viewToken: token(), sortOrder: index } });
      await prisma.rSVP.create({ data: { eventId: ids.groupEvent, passId: pass.id, attendeeKey: `pass:${pass.id}`, guestEmail: item.contactEmail, guestName: item.contactName, status: RsvpStatus.CONFIRMED } });
    }
    const mail = await Promise.all([booking, other].map((item) => prisma.outboxMessage.create({ data: { kind: "group-booking", payload: { to: item.contactEmail, bookingId: item.id, manageToken: token(), reason: "booked" } } })));
    mailIds.push(...mail.map((row) => row.id));
    // Anonymising one pass registration of a booking that stays leaves the booking's manage-link email.
    const otherPassRsvp = await prisma.rSVP.findFirstOrThrow({ where: { pass: { bookingId: other.id } }, select: { id: true } });
    await prisma.$transaction((tx) => anonymiseRegistrations(tx, [otherPassRsvp.id]));
    await prisma.$transaction((tx) => anonymiseBookings(tx, [booking.id]));
    expect((await prisma.outboxMessage.findMany({ where: { id: { in: mail.map((row) => row.id) } }, select: { id: true } })).map((row) => row.id)).toEqual([mail[1]!.id]);
  });
});

describe("account deletion of rows no foreign key reaches", () => {
  beforeAll(async () => {
    await prisma.verificationToken.createMany({
      data: [
        { identifier: `mfa:${ids.ada}`, token: token(), expires: at("2099-01-01T00:00:00.000Z") },
        { identifier: `email-verification:${ids.ada}`, token: token(), expires: at("2099-01-01T00:00:00.000Z") },
        { identifier: `reset:${adaEmail}`, token: token(), expires: at("2099-01-01T00:00:00.000Z") },
        { identifier: `mfa:${ids.bob}`, token: token(), expires: at("2099-01-01T00:00:00.000Z") },
        { identifier: `reset:${bobEmail}`, token: token(), expires: at("2099-01-01T00:00:00.000Z") },
      ],
    });
    await prisma.eventInvite.createMany({ data: [{ eventId: ids.event, email: adaEmail.toUpperCase() }, { eventId: ids.event, email: bobEmail }] });
    await prisma.seriesInvite.createMany({ data: [{ eventSeriesId: ids.series, email: adaEmail }, { eventSeriesId: ids.series, email: bobEmail }] });
    await prisma.eventCollaboratorInvite.createMany({
      data: [adaEmail, bobEmail].map((email) => ({ eventId: ids.event, email, tokenHash: randomBytes(32).toString("hex"), permissions: ["CHECK_IN" as const], createdByUserId: ids.staff, expiresAt: at("2099-01-01T00:00:00.000Z") })),
    });
    const messages = await Promise.all([
      { status: OutboxStatus.PENDING, to: adaEmail },
      { status: OutboxStatus.SENT, to: adaEmail },
      { status: OutboxStatus.FAILED, to: adaEmail },
      { status: OutboxStatus.PROCESSING, to: adaEmail },
      { status: OutboxStatus.PENDING, to: bobEmail },
    ].map(({ status, to }) => prisma.outboxMessage.create({
      data: {
        kind: "password-reset", status, payload: { to, url: `https://example.test/reset/${suffix}` },
        sentAt: status === OutboxStatus.SENT ? new Date() : null,
        lockedAt: status === OutboxStatus.PROCESSING ? new Date() : null,
      },
    })));
    outboxIds.push(...messages.map((message) => message.id));
    // Call-for-speakers proposals: Ada's signed-in one goes, and so does one
    // sent signed out to her verified address, as the export counts it as hers
    // (docs/SPEAKER_CALL.md). Bob's stays.
    const call = await prisma.speakerCall.create({ data: { eventId: ids.event, status: "OPEN" } });
    await prisma.speakerProposal.createMany({
      data: [
        { callId: call.id, title: "Ada's talk", submitterName: "Ada", submitterEmail: adaEmail.toLowerCase(), userId: ids.ada, submittedAt: new Date() },
        { callId: call.id, title: "Sent by email", submitterName: "Ada", submitterEmail: adaEmail.toLowerCase(), submittedAt: new Date() },
        { callId: call.id, title: "Bob's talk", submitterName: "Bob", submitterEmail: bobEmail.toLowerCase(), userId: ids.bob, submittedAt: new Date() },
      ],
    });
    // Follows made with an address before signing in (docs/FOLLOWERS.md); Ada's goes, Bob's stays.
    await prisma.organisationFollower.createMany({
      data: [adaEmail, bobEmail].map((email) => ({ organisationId: ids.org, email: email.toLowerCase(), source: "organisation_page", confirmedAt: new Date() })),
    });
  });

  it("deletes the account's tokens, invitations and mail, and nobody else's", async () => {
    const counts = await prisma.$transaction((tx) => deleteForUser(tx, { userId: ids.ada, email: adaEmail }));
    expect(counts).toEqual({ VerificationToken: 3, EventInvite: 1, EventCollaboratorInvite: 1, SeriesInvite: 1, OutboxMessage: 3, SpeakerProposal: 2, OrganisationFollower: 1 });
    expect(await prisma.organisationFollower.findMany({ where: { organisationId: ids.org }, select: { email: true } })).toEqual([{ email: bobEmail.toLowerCase() }]);
    expect((await prisma.speakerProposal.findMany({ where: { call: { eventId: ids.event } }, select: { title: true }, orderBy: { title: "asc" } })).map((row) => row.title)).toEqual(["Bob's talk"]);

    expect(await prisma.verificationToken.count({ where: { identifier: { in: [`mfa:${ids.ada}`, `email-verification:${ids.ada}`, `reset:${adaEmail}`] } } })).toBe(0);
    expect(await prisma.verificationToken.count({ where: { identifier: { in: [`mfa:${ids.bob}`, `reset:${bobEmail}`] } } })).toBe(2);
    expect(await prisma.eventInvite.findMany({ where: { eventId: ids.event }, select: { email: true } })).toEqual([{ email: bobEmail }]);
    expect(await prisma.seriesInvite.findMany({ where: { eventSeriesId: ids.series }, select: { email: true } })).toEqual([{ email: bobEmail }]);
    expect(await prisma.eventCollaboratorInvite.findMany({ where: { eventId: ids.event }, select: { email: true } })).toEqual([{ email: bobEmail }]);
    // A message a worker holds right now is left to finish.
    const left = await prisma.outboxMessage.findMany({ where: { id: { in: outboxIds } }, select: { status: true } });
    expect(left.map((message) => message.status).sort()).toEqual([OutboxStatus.PENDING, OutboxStatus.PROCESSING]);
  });

  it("does nothing by email for an account without one", async () => {
    // Bob's follow was made with his address, not his account, so it stays.
    expect(await deleteForUser(prisma, { userId: ids.bob, email: null })).toEqual({ VerificationToken: 1, EventInvite: 0, EventCollaboratorInvite: 0, SeriesInvite: 0, OutboxMessage: 0, SpeakerProposal: 1, OrganisationFollower: 0 });
  });
});

describe("the database rules the registry records", () => {
  it("cascades and clears links when a user row is deleted", async () => {
    const user = await prisma.user.create({ data: { email: `gone-${suffix}@example.test`, name: "Gone Example" } });
    await prisma.session.create({ data: { sessionToken: token(), userId: user.id, expires: at("2099-01-01T00:00:00.000Z") } });
    await prisma.account.create({ data: { userId: user.id, type: "oauth", provider: "google", providerAccountId: `gone-${suffix}` } });
    await prisma.membership.create({ data: { userId: user.id, organisationId: ids.org, role: "MEMBER" } });
    const audit = await prisma.auditEvent.create({ data: { action: "TEST_ACTION", actorUserId: user.id, organisationId: ids.org } });
    const rsvp = await prisma.rSVP.create({ data: { eventId: ids.crewEvent, userId: user.id, attendeeKey: `user:${user.id}`, status: RsvpStatus.CONFIRMED } });

    await prisma.user.delete({ where: { id: user.id } });

    expect(await prisma.session.count({ where: { userId: user.id } })).toBe(0);
    expect(await prisma.account.count({ where: { userId: user.id } })).toBe(0);
    expect(await prisma.membership.count({ where: { userId: user.id } })).toBe(0);
    expect((await prisma.auditEvent.findUniqueOrThrow({ where: { id: audit.id } })).actorUserId).toBeNull();
    // Set null keeps the registration; account deletion anonymises it first (the registry's rule).
    expect((await prisma.rSVP.findUniqueOrThrow({ where: { id: rsvp.id } })).userId).toBeNull();
  });
});
