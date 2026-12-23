import { randomUUID } from "node:crypto";
import { EventPrivacyType, EventStatus, MembershipRole, RegistrationFieldType, RegistrationMode, RsvpStatus, SoloPolicy, type Event } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/lib/actionRateLimit", () => ({
  isActionRateLimited: async () => false,
  isUserRateLimited: async () => false,
  isRegistrationRateLimited: async () => false,
  isPassManageLinkRateLimited: async () => false,
}));
vi.mock("@/lib/rateLimit", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/rateLimit")>()), checkRegistrationRateLimit: async () => true }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { prisma } from "@/lib/db";
import { submitRsvpCore } from "@/lib/rsvpCore";
import { deleteRsvpForUser, restoreRsvpForUser, updateRsvpRegistrationForUser } from "@/lib/core/rsvpAdmin";
import { GUARDIAN_CONSENT_VERSION } from "@/lib/guardianConsent";
import { listAttendeesPage } from "@/lib/eventDashboard/attendees";
import { flushWebhookEmits } from "@/lib/webhooks/emit";
import { POST as rsvpPost } from "@/app/api/rsvp/route";
import { CHILDREN_NOT_TAKEN, CHILD_CONSENT_REQUIRED } from "@/lib/childRegistration";

/*
 * Parents registering their own children on a single event (docs/FEATURES.md,
 * "Registering children"): off until the organiser turns it on; each child
 * gets their own registration and ticket with the parent's email, the same
 * status, and the parent's answers; one email lists every ticket; a
 * registration is never split across the last places; the guest form gives
 * the same answer whether or not the address is already registered; limits,
 * names and consent are checked; the mobile API (no `children` option) is
 * unchanged.
 */

const suffix = randomUUID().replaceAll("-", "").slice(0, 16);
const orgSlug = `children-${suffix}`;
let organisationId = "";
let organiserId = "";
let parentUserId = "";
const parentAccountEmail = `children-account-${suffix}@example.test`;
const startedAt = new Date();

async function createEvent(input: { capacity?: number | null; allowChildren?: boolean; maxChildren?: number; privacyType?: EventPrivacyType; team?: boolean } = {}): Promise<Event> {
  return prisma.event.create({
    data: {
      organisationId,
      title: `Family workshop ${suffix}`,
      slug: `ev-${randomUUID().slice(0, 8)}`,
      startDateTime: new Date("2035-01-01T10:00:00.000Z"),
      endDateTime: new Date("2035-01-01T12:00:00.000Z"),
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: input.privacyType ?? EventPrivacyType.PUBLIC,
      capacity: input.capacity ?? null,
      allowChildren: input.allowChildren ?? true,
      maxChildrenPerRegistration: input.maxChildren ?? 3,
      ...(input.team ? { registrationMode: RegistrationMode.TEAM, teamMaxSize: 4, soloPolicy: SoloPolicy.SOLO_ALLOWED } : {}),
      page: { create: { isPublished: true } },
    },
  });
}

const fresh = (label: string) => `children-${label}-${randomUUID().slice(0, 8)}@example.test`;

function body(event: Event, email: string, children: string[] | undefined, extra: Record<string, unknown> = {}) {
  return {
    orgSlug,
    eventSlug: event.slug,
    guestEmail: email,
    name: "Priya Parent",
    answers: {},
    ...(children ? { children: children.map((name) => ({ name })), guardianConsent: true } : {}),
    ...extra,
  };
}

/** The answer the public form gets, through the real route. */
async function post(payload: unknown) {
  const response = await rsvpPost(new Request("https://events.example.test/api/rsvp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  }));
  return { status: response.status, body: await response.json() as { ok: boolean; error?: string; data?: Record<string, unknown> } };
}

const rowsOf = (event: Event) => prisma.rSVP.findMany({ where: { eventId: event.id }, orderBy: [{ createdAt: "asc" }, { attendeeKey: "asc" }] });

describe.sequential("parents registering their children on a single event", () => {
  beforeAll(async () => {
    organiserId = (await prisma.user.create({ data: { email: `children-owner-${suffix}@example.test`, name: "Children Owner", emailVerified: new Date() } })).id;
    parentUserId = (await prisma.user.create({ data: { email: parentAccountEmail, name: "Account Parent", emailVerified: new Date() } })).id;
    organisationId = (await prisma.organisation.create({ data: { name: `Children ${suffix}`, slug: orgSlug } })).id;
    await prisma.membership.create({ data: { userId: organiserId, organisationId, role: MembershipRole.OWNER } });
  });

  afterAll(async () => {
    await flushWebhookEmits();
    await prisma.outboxMessage.deleteMany({ where: { createdAt: { gte: startedAt } } });
    if (organisationId) await prisma.organisation.delete({ where: { id: organisationId } });
    await prisma.user.deleteMany({ where: { email: { endsWith: `-${suffix}@example.test` } } });
    await prisma.$disconnect();
  });

  it("offers nothing while the setting is off: children are refused and nothing is saved", async () => {
    const event = await createEvent({ allowChildren: false });
    const refused = await post(body(event, fresh("off"), ["Kid One"]));
    expect(refused).toEqual({ status: 400, body: { ok: false, error: CHILDREN_NOT_TAKEN } });
    expect(await prisma.rSVP.count({ where: { eventId: event.id } })).toBe(0);
    // Without children the form works exactly as before.
    const alone = await post(body(event, fresh("alone"), undefined));
    expect(alone).toEqual({ status: 200, body: { ok: true, data: { status: "CONFIRMED", ticketToken: null, teamId: null } } });
  });

  it("registers a guest parent and two children: own tickets, the parent's email, consent recorded per child, no copied answers, one email, nothing about children on screen", async () => {
    const event = await createEvent({ capacity: 10 });
    const form = await prisma.eventRegistrationForm.create({ data: { eventId: event.id } });
    const phone = await prisma.eventRegistrationField.create({ data: { formId: form.id, key: "phone", label: "Phone", type: RegistrationFieldType.TEXT, required: true } });
    const email = fresh("family");
    const answer = await post(body(event, email, ["Kiran Parent", "Meera Parent"], { answers: { phone: "0123" } }));
    expect(answer).toEqual({
      status: 200,
      // The guest answer is the same as without children (and for an address already registered).
      body: { ok: true, data: { status: "CONFIRMED", ticketToken: null, teamId: null } },
    });
    const rows = await rowsOf(event);
    expect(rows).toHaveLength(3);
    const parent = rows.find((row) => row.attendeeKey === `guest:${email}`)!;
    const children = rows.filter((row) => row.guardianRsvpId === parent.id).sort((a, b) => a.attendeeKey.localeCompare(b.attendeeKey));
    expect(children.map((row) => [row.guestName, row.attendeeKey, row.guestEmail, row.status, row.guestSelfSignUp])).toEqual([
      ["Kiran Parent", `child:${parent.id}:1`, email, RsvpStatus.CONFIRMED, false],
      ["Meera Parent", `child:${parent.id}:2`, email, RsvpStatus.CONFIRMED, false],
    ]);
    expect(new Set(rows.map((row) => row.checkInToken)).size).toBe(3);
    // The parent's answers stay the parent's: never copied onto a child.
    expect(await prisma.rsvpAnswer.count({ where: { fieldId: phone.id, valueText: "0123" } })).toBe(1);
    expect(await prisma.rsvpAnswer.count({ where: { rsvpId: { in: children.map((row) => row.id) } } })).toBe(0);
    // Each child records who consented, when and to which wording.
    for (const child of children) {
      expect(child).toMatchObject({ guardianName: "Priya Parent", guardianEmail: email, guardianConsentVersion: GUARDIAN_CONSENT_VERSION });
      expect(child.guardianConsentAt).toBeInstanceOf(Date);
    }
    // One confirmation email for the whole registration, listing both children's tickets.
    const emails = await prisma.outboxMessage.findMany({ where: { kind: "rsvp-confirmation", payload: { path: ["to"], equals: email } } });
    expect(emails).toHaveLength(1);
    expect((emails[0]!.payload as { children?: string[] }).children).toEqual(children.map((row) => row.checkInToken));

    // Guests · People: each child shows who registered them.
    const page = await listAttendeesPage({ kind: "event", eventId: event.id, organisationId }, {}, { origin: "https://events.example.test", teamMode: false });
    const kiran = page.rows.find((row) => row.guestName === "Kiran Parent")!;
    expect(kiran.childOf).toMatchObject({ name: "Priya Parent", email });
    expect(kiran.answers.map((answer) => answer.label)).toEqual(expect.arrayContaining(["Parent or guardian", "Guardian consent"]));
    const priya = page.rows.find((row) => row.guestName === "Priya Parent")!;
    expect(priya.childOf).toBeNull();
    expect(priya.family?.children.map((child) => child.name)).toEqual(["Kiran Parent", "Meera Parent"]);
  });

  it("answers an address that is already registered exactly like a new one, creates nothing, and its email says the children were not added", async () => {
    const event = await createEvent();
    const email = fresh("again");
    const first = await post(body(event, email, undefined));
    const again = await post(body(event, email.toUpperCase(), ["Kid Again", "Kid Two"]));
    expect(again).toEqual(first);
    expect(again.body.data).not.toHaveProperty("children");
    expect(await prisma.rSVP.count({ where: { eventId: event.id } })).toBe(1);
    const notices = await prisma.outboxMessage.findMany({ where: { kind: "rsvp-confirmation", payload: { path: ["to"], equals: email } }, orderBy: { createdAt: "asc" } });
    expect((notices.at(-1)!.payload as { childrenNotAdded?: number }).childrenNotAdded).toBe(2);
    // A signed-in parent already registered is told plainly that the children were not added.
    const signedEvent = await createEvent();
    await submitRsvpCore({ orgSlug, eventSlug: signedEvent.slug, name: "", answers: {} }, { userId: parentUserId });
    const repeat = await submitRsvpCore({ orgSlug, eventSlug: signedEvent.slug, name: "", answers: {} }, { userId: parentUserId, children: { children: [{ name: "Late Kid" }], guardianConsent: true } });
    expect(repeat).toMatchObject({ ok: false, error: expect.stringContaining("Your children were not added") });
    expect(await prisma.rSVP.count({ where: { eventId: signedEvent.id } })).toBe(1);
  });

  it("never splits a registration: too few places refuses it before saving, a full event waitlists everyone", async () => {
    const event = await createEvent({ capacity: 3 });
    await post(body(event, fresh("early"), undefined));
    const refused = await post(body(event, fresh("big"), ["Kid A", "Kid B"]));
    expect(refused).toEqual({ status: 400, body: { ok: false, error: "Only 2 places are left, not enough for you and your 2 children. Register fewer children, or ask the organiser." } });
    expect(await prisma.rSVP.count({ where: { eventId: event.id } })).toBe(1);

    const fits = await post(body(event, fresh("fits"), ["Kid C"]));
    expect(fits.body).toMatchObject({ ok: true, data: { status: "CONFIRMED" } });
    expect(await prisma.rSVP.count({ where: { eventId: event.id, status: RsvpStatus.CONFIRMED } })).toBe(3);

    const waiting = await post(body(event, fresh("waiting"), ["Kid D", "Kid E"]));
    expect(waiting.body).toMatchObject({ ok: true, data: { status: "WAITLISTED" } });
    expect(await prisma.rSVP.count({ where: { eventId: event.id, status: RsvpStatus.WAITLISTED } })).toBe(3);
  });

  it("never goes over capacity when families race for the last places", async () => {
    const event = await createEvent({ capacity: 4 });
    const results = await Promise.all(Array.from({ length: 5 }, (_, index) => post(body(event, fresh(`race-${index}`), [`Racer ${index} Kid`]))));
    expect(results.every((result) => result.status === 200 || result.status === 400)).toBe(true);
    const confirmed = await prisma.rSVP.count({ where: { eventId: event.id, status: RsvpStatus.CONFIRMED } });
    expect(confirmed).toBe(4);
    // Every family that got in has both its places, or both wait together.
    const rows = await rowsOf(event);
    for (const parent of rows.filter((row) => row.attendeeKey.startsWith("guest:"))) {
      const kids = rows.filter((row) => row.guardianRsvpId === parent.id);
      expect(kids).toHaveLength(1);
      expect(kids[0]!.status).toBe(parent.status);
    }
  });

  it("checks the limit, the names and the consent, saving nothing", async () => {
    const event = await createEvent({ maxChildren: 2 });
    // A new address each time: every place in a request counts against the per-email limit.
    const nextEmail = () => fresh("rules");
    expect((await post(body(event, nextEmail(), ["A Kid", "B Kid", "C Kid"]))).body).toEqual({ ok: false, error: "Register at most 2 children with you." });
    expect((await post(body(event, nextEmail(), ["  priya   PARENT "]))).body).toEqual({ ok: false, error: "priya   PARENT is your name. Add each child with their own name." });
    expect((await post(body(event, nextEmail(), ["Same Kid", "same kid"]))).body).toEqual({ ok: false, error: "same kid is in this registration twice. Each child needs their own name." });
    expect((await post(body(event, nextEmail(), ["A Kid"], { guardianConsent: false }))).body).toEqual({ ok: false, error: CHILD_CONSENT_REQUIRED });
    // More than ten, a NUL byte, or a link in a name is refused by the route's schema.
    expect((await post(body(event, nextEmail(), Array.from({ length: 11 }, (_, index) => `Kid ${index}`)))).status).toBe(400);
    expect((await post(body(event, nextEmail(), ["Bad\u0000Kid"]))).status).toBe(400);
    expect((await post(body(event, nextEmail(), ["www.example.com"]))).status).toBe(400);
    expect((await post({ ...body(event, nextEmail(), undefined), children: "Kid" })).status).toBe(400);
    expect(await prisma.rSVP.count({ where: { eventId: event.id } })).toBe(0);
  });

  it("refuses children on team events and series dates, and leaves the mobile path (no children option) unchanged", async () => {
    const team = await createEvent({ team: true });
    expect((await post(body(team, fresh("team"), ["Team Kid"]))).body).toEqual({ ok: false, error: CHILDREN_NOT_TAKEN });
    expect((await post({ orgSlug, eventInstanceId: "instance-unknown", guestEmail: fresh("series"), name: "Series Parent", children: [{ name: "Series Kid" }], guardianConsent: true })).body).toEqual({ ok: false, error: CHILDREN_NOT_TAKEN });
    // The mobile API calls the core without `children`: a body's children are ignored.
    const event = await createEvent();
    const mobile = await submitRsvpCore(body(event, fresh("mobile"), ["Mobile Kid"]), { userId: null });
    expect(mobile).toMatchObject({ ok: true });
    expect(mobile.ok && mobile.data && "children" in mobile.data).toBe(false);
    expect(await prisma.rSVP.count({ where: { eventId: event.id } })).toBe(1);
  });

  it("puts every child on approval with the parent on an approval event", async () => {
    const event = await createEvent({ privacyType: EventPrivacyType.APPROVAL_REQUIRED, capacity: 1 });
    const result = await post(body(event, fresh("approval"), ["Kid Approve", "Kid Wait"]));
    expect(result.body).toMatchObject({ ok: true, data: { status: "PENDING_APPROVAL" } });
    expect((await rowsOf(event)).map((row) => row.status)).toEqual([RsvpStatus.PENDING_APPROVAL, RsvpStatus.PENDING_APPROVAL, RsvpStatus.PENDING_APPROVAL]);
  });

  it("gives a signed-in parent the children's tickets; organiser edits keep the child's key; removing the parent removes the family after confirming, and Undo brings it back", async () => {
    const event = await createEvent();
    const result = await submitRsvpCore({ orgSlug, eventSlug: event.slug, name: "", answers: {} }, { userId: parentUserId, children: { children: [{ name: "Signed Kid" }], guardianConsent: true } });
    expect(result).toMatchObject({ ok: true, data: { status: "CONFIRMED", children: [{ name: "Signed Kid" }] } });
    if (!result.ok || !result.data?.children) throw new Error("expected children");
    const kid = await prisma.rSVP.findUniqueOrThrow({ where: { checkInToken: result.data.children[0]!.ticketToken! } });
    expect(kid).toMatchObject({ guestName: "Signed Kid", guestEmail: parentAccountEmail, userId: null });

    // The organiser edits the child's name: the child keeps its own key and the parent's email.
    expect(await updateRsvpRegistrationForUser(organiserId, { organisationSlug: orgSlug, eventId: event.id, rsvpId: kid.id, name: "Signed Kiddo", guestEmail: parentAccountEmail, answers: {} })).toEqual({ ok: true });
    expect(await prisma.rSVP.findUniqueOrThrow({ where: { id: kid.id } })).toMatchObject({ guestName: "Signed Kiddo", attendeeKey: kid.attendeeKey });

    // Removing the parent needs the organiser to confirm the whole family.
    const parent = await prisma.rSVP.findFirstOrThrow({ where: { eventId: event.id, userId: parentUserId } });
    expect(await deleteRsvpForUser(organiserId, { organisationSlug: orgSlug, eventId: event.id, rsvpId: parent.id })).toMatchObject({ ok: false, code: "HAS_CHILDREN", error: expect.stringContaining("Signed Kiddo") });
    expect(await prisma.rSVP.count({ where: { eventId: event.id } })).toBe(2);
    const removed = await deleteRsvpForUser(organiserId, { organisationSlug: orgSlug, eventId: event.id, rsvpId: parent.id, withChildren: true });
    expect(removed).toMatchObject({ ok: true });
    expect(await prisma.rSVP.count({ where: { eventId: event.id } })).toBe(0);
    if (!removed.ok) throw new Error("expected removal");
    // Undo restores the whole family, the child linked to the restored parent with its consent record.
    expect(await restoreRsvpForUser(organiserId, { organisationSlug: orgSlug, undoId: removed.data!.undoId })).toEqual({ ok: true });
    const restoredParent = await prisma.rSVP.findFirstOrThrow({ where: { eventId: event.id, userId: parentUserId } });
    const restoredKid = await prisma.rSVP.findUniqueOrThrow({ where: { checkInToken: kid.checkInToken } });
    expect(restoredKid).toMatchObject({ guardianRsvpId: restoredParent.id, guestName: "Signed Kiddo", guardianEmail: parentAccountEmail, guardianConsentVersion: GUARDIAN_CONSENT_VERSION });
    // A single child can be removed on its own.
    expect(await deleteRsvpForUser(organiserId, { organisationSlug: orgSlug, eventId: event.id, rsvpId: restoredKid.id })).toMatchObject({ ok: true });
    expect(await prisma.rSVP.count({ where: { eventId: event.id } })).toBe(1);
  });

  it("keeps the child key rule in the database", async () => {
    const event = await createEvent();
    await post(body(event, fresh("db"), undefined));
    const parent = (await rowsOf(event))[0]!;
    await expect(prisma.rSVP.create({ data: { eventId: event.id, attendeeKey: `guest:${fresh("x")}`, guardianRsvpId: parent.id } })).rejects.toThrow();
    await expect(prisma.event.update({ where: { id: event.id }, data: { maxChildrenPerRegistration: 11 } })).rejects.toThrow();
    await expect(prisma.event.update({ where: { id: event.id }, data: { maxChildrenPerRegistration: 0 } })).rejects.toThrow();
  });
});
