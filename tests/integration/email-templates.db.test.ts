import { randomUUID } from "node:crypto";
import { EventPrivacyType, EventStatus, MembershipRole, RsvpStatus } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Organisation email templates (docs/EMAIL_TEMPLATES.md).
 *
 * The rules under test: only the organisation's owners and admins can save,
 * reset, preview or test templates; templates are sanitised on the server
 * before they are stored; delivery uses an organisation's own design for
 * its own mail only; a stored template that no longer passes is never sent
 * (Yuyu's built-in email goes instead); and a test goes only to the
 * member's own verified address.
 */

const identity = vi.hoisted(() => ({ id: "" }));
const sent = vi.hoisted(() => ({ messages: [] as Array<Record<string, unknown>> }));
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id } } : null) }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/outboxWorker", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/outboxWorker")>()), startOutboxWorker: vi.fn() }));
vi.mock("@/lib/email/transporter", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/email/transporter")>()),
  getEmailTransport: async () => ({
    from: "test@example.test",
    source: "env",
    transporter: {
      sendMail: async (message: Record<string, unknown>) => {
        sent.messages.push(message);
        return { accepted: [message.to], rejected: [] };
      },
    },
  }),
}));

import { prisma } from "@/lib/db";
import { previewEmailTemplate, resetEmailTemplate, saveEmailTemplate, sendEmailTemplateTest } from "@/app/actions/email-templates";
import { deliverOutboxBatch, enqueueRsvpConfirmation } from "@/lib/outbox";
import { listOrganisationEmailTemplates } from "@/lib/emailTemplates/management";
import { clearOutboxQueue } from "../helpers/queues";

const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
let orgId = "";
let orgSlug = "";
let otherOrgId = "";
let ownerId = "";
let adminId = "";
let memberId = "";
let otherAdminId = "";
let eventId = "";
let otherEventId = "";

function as(userId: string) {
  identity.id = userId;
}

const ticketTemplate = '<h2>Hi from {{organisation}}</h2><p>{{greeting}}</p><a href="{{ticketUrl}}">Ticket for {{event}}</a>';

async function guestTicket(forEventId: string, email: string) {
  const rsvp = await prisma.rSVP.create({ data: { eventId: forEventId, guestName: "Priya", guestEmail: email, attendeeKey: `guest:${email}`, status: RsvpStatus.CONFIRMED } });
  const event = await prisma.event.findUniqueOrThrow({ where: { id: forEventId }, select: { title: true } });
  await enqueueRsvpConfirmation(prisma, { to: email, eventTitle: event.title, status: RsvpStatus.CONFIRMED, checkInToken: rsvp.checkInToken });
  return rsvp;
}

async function deliverAndTake() {
  sent.messages.length = 0;
  await deliverOutboxBatch(50);
  return [...sent.messages];
}

describe("organisation email templates", () => {
  beforeAll(async () => {
    const user = (role: string, verified = true) => prisma.user.create({ data: { email: `${role}-${suffix}@example.test`, name: role, emailVerified: verified ? new Date() : null } });
    [ownerId, adminId, memberId, otherAdminId] = (await Promise.all([user("owner"), user("admin", false), user("member"), user("other-admin")])).map((row) => row.id);
    const org = await prisma.organisation.create({ data: { name: `Riverside ${suffix}`, slug: `riverside-${suffix}` } });
    const other = await prisma.organisation.create({ data: { name: `Other ${suffix}`, slug: `other-${suffix}` } });
    [orgId, orgSlug, otherOrgId] = [org.id, org.slug, other.id];
    await prisma.membership.createMany({
      data: [
        { organisationId: orgId, userId: ownerId, role: MembershipRole.OWNER },
        { organisationId: orgId, userId: adminId, role: MembershipRole.ADMIN },
        { organisationId: orgId, userId: memberId, role: MembershipRole.MEMBER },
        { organisationId: otherOrgId, userId: otherAdminId, role: MembershipRole.OWNER },
      ],
    });
    const event = (organisationId: string, slug: string) => prisma.event.create({ data: {
      organisationId,
      title: `Meetup ${slug}`,
      slug,
      startDateTime: new Date("2031-03-14T10:00:00.000Z"),
      endDateTime: new Date("2031-03-14T16:00:00.000Z"),
      timezone: "UTC",
      location: "Hall B",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      page: { create: { isPublished: true } },
    } });
    eventId = (await event(orgId, `meetup-${suffix}`)).id;
    otherEventId = (await event(otherOrgId, `other-meetup-${suffix}`)).id;
  });

  beforeEach(async () => {
    await clearOutboxQueue();
    as("");
  });

  afterAll(async () => {
    await prisma.outboxMessage.deleteMany({ where: { organisationId: { in: [orgId, otherOrgId] } } });
    await prisma.organisation.deleteMany({ where: { id: { in: [orgId, otherOrgId] } } });
    await prisma.user.deleteMany({ where: { id: { in: [ownerId, adminId, memberId, otherAdminId] } } });
  });

  it("refuses signed-out people, members and other organisations' admins", async () => {
    const draft = { organisationSlug: orgSlug, kind: "registration-confirmed", html: ticketTemplate, subject: "Hi {{event}}" };
    expect((await saveEmailTemplate(draft)).ok).toBe(false);
    as(memberId);
    expect(await saveEmailTemplate(draft)).toMatchObject({ ok: false, error: expect.stringMatching(/do not have permission/) });
    expect((await previewEmailTemplate(draft)).ok).toBe(false);
    expect((await resetEmailTemplate({ organisationSlug: orgSlug, kind: "registration-confirmed" })).ok).toBe(false);
    as(otherAdminId);
    expect((await saveEmailTemplate(draft)).ok).toBe(false);
    expect((await sendEmailTemplateTest(draft)).ok).toBe(false);
    expect(await prisma.organisationEmailTemplate.count({ where: { organisationId: orgId } })).toBe(0);
  });

  it("refuses unknown kinds and extra fields", async () => {
    as(ownerId);
    expect((await saveEmailTemplate({ organisationSlug: orgSlug, kind: "password-reset", html: "<p>x</p>", subject: "x" })).ok).toBe(false);
    expect((await saveEmailTemplate({ organisationSlug: orgSlug, kind: "layout", html: "<p>{{content}}</p>", organisationId: otherOrgId })).ok).toBe(false);
  });

  it("refuses a template with errors and says why", async () => {
    as(adminId);
    const result = await saveEmailTemplate({ organisationSlug: orgSlug, kind: "registration-confirmed", html: '<p>{{nope}}</p><a href="https://evil.test/?t={{ticketUrl}}">x</a>', subject: "Hi" });
    expect(result.ok).toBe(false);
    expect(result.issues?.filter((issue) => issue.severity === "error").map((issue) => issue.message).join("\n")).toMatch(/nope[\s\S]*whole link destination/);
    expect(await prisma.organisationEmailTemplate.count({ where: { organisationId: orgId } })).toBe(0);
  });

  it("saves a sanitised template and audits it without its content", async () => {
    as(adminId);
    const result = await saveEmailTemplate({ organisationSlug: orgSlug, kind: "registration-confirmed", html: `${ticketTemplate}<script>alert(1)</script><p onclick="x()">Extra</p>`, subject: "  Your place at {{event}}  " });
    expect(result.ok).toBe(true);
    const row = await prisma.organisationEmailTemplate.findUniqueOrThrow({ where: { organisationId_kind: { organisationId: orgId, kind: "registration-confirmed" } } });
    expect(row.html).not.toMatch(/script|onclick/);
    expect(row.subject).toBe("Your place at {{event}}");
    expect(row.updatedByUserId).toBe(adminId);
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { organisationId: orgId, action: "EMAIL_TEMPLATE_CREATED" } });
    expect(audit.metadata).toMatchObject({ kind: "registration-confirmed" });
    expect(JSON.stringify(audit.metadata)).not.toContain("Hi from");

    expect((await saveEmailTemplate({ organisationSlug: orgSlug, kind: "registration-confirmed", html: ticketTemplate, subject: "Your place at {{event}}" })).ok).toBe(true);
    expect(await prisma.auditEvent.count({ where: { organisationId: orgId, action: "EMAIL_TEMPLATE_UPDATED" } })).toBe(1);
  });

  it("saves a layout with a brand colour and refuses a bad colour", async () => {
    as(ownerId);
    expect((await saveEmailTemplate({ organisationSlug: orgSlug, kind: "layout", html: '<html><body style="background: {{accentColor}}"><div id="org-layout">{{content}}</div></body></html>', accentColor: "red" })).ok).toBe(false);
    expect((await saveEmailTemplate({ organisationSlug: orgSlug, kind: "layout", html: '<html><body style="background: {{accentColor}}"><div id="org-layout">{{content}}</div></body></html>', accentColor: "#0055AA" })).ok).toBe(true);
    const layout = await prisma.organisationEmailTemplate.findUniqueOrThrow({ where: { organisationId_kind: { organisationId: orgId, kind: "layout" } } });
    expect(layout.accentColor).toBe("#0055AA");
    expect(layout.subject).toBeNull();
  });

  it("sends the organisation's design for its own mail, with the calendar invite kept", async () => {
    await guestTicket(eventId, `guest-a-${suffix}@example.test`);
    const [message] = await deliverAndTake();
    expect(message?.subject).toBe(`Your place at Meetup meetup-${suffix}`);
    expect(message?.html).toContain('id="org-layout"');
    expect(message?.html).toContain("background: #0055AA");
    expect(message?.html).toContain(`Hi from Riverside ${suffix}`);
    expect(message?.html).toContain("Hello Priya,");
    expect(message?.html).toMatch(/href="https?:\/\/[^"]+\/ticket\/[^"]+"/);
    expect(String(message?.text)).toContain("/ticket/");
    expect(message?.icalEvent).toBeTruthy();
  });

  it("never applies one organisation's design to another's mail", async () => {
    await guestTicket(otherEventId, `guest-b-${suffix}@example.test`);
    const [message] = await deliverAndTake();
    expect(message?.subject).toBe(`RSVP Confirmed: Meetup other-meetup-${suffix}`);
    expect(message?.html).not.toContain("org-layout");
  });

  it("wraps emails it has not designed in the organisation's layout, with Yuyu's wording", async () => {
    as(ownerId);
    await prisma.rSVP.create({ data: { eventId, guestName: "Sam", guestEmail: `wait-${suffix}@example.test`, attendeeKey: `guest:wait-${suffix}@example.test`, status: RsvpStatus.WAITLISTED } }).then((rsvp) =>
      enqueueRsvpConfirmation(prisma, { to: `wait-${suffix}@example.test`, eventTitle: `Meetup meetup-${suffix}`, status: RsvpStatus.WAITLISTED, checkInToken: rsvp.checkInToken }),
    );
    const [message] = await deliverAndTake();
    expect(message?.subject).toBe(`RSVP Waitlisted: Meetup meetup-${suffix}`);
    expect(message?.html).toContain('id="org-layout"');
    expect(message?.html).toContain("placed on the waitlist");
  });

  it("falls back to Yuyu's email when a stored template no longer passes", async () => {
    await prisma.organisationEmailTemplate.update({
      where: { organisationId_kind: { organisationId: orgId, kind: "registration-confirmed" } },
      data: { html: "<p>{{retiredValue}}</p>" },
    });
    await guestTicket(eventId, `guest-c-${suffix}@example.test`);
    const [message] = await deliverAndTake();
    expect(message?.subject).toBe(`RSVP Confirmed: Meetup meetup-${suffix}`);
    expect(message?.html).toContain("View Your Ticket");
  });

  it("falls back to Yuyu's email for a stored template that only tests its required link, and marks it for attention", async () => {
    // Passed the check before a required value had to be shown, not only tested.
    const onlyTested = "<p>{{greeting}}</p>{{#if ticketUrl}}<p>Your ticket is ready.</p>{{/if}}";
    await prisma.organisationEmailTemplate.update({
      where: { organisationId_kind: { organisationId: orgId, kind: "registration-confirmed" } },
      data: { html: onlyTested },
    });
    const rows = await listOrganisationEmailTemplates(orgId);
    expect(rows.find((row) => row.id === "registration-confirmed")?.needsAttention).toBe(true);
    expect(rows.find((row) => row.id === "layout")?.needsAttention).toBe(false);

    await guestTicket(eventId, `guest-r-${suffix}@example.test`);
    const [message] = await deliverAndTake();
    expect(message?.subject).toBe(`RSVP Confirmed: Meetup meetup-${suffix}`);
    expect(message?.html).toContain("View Your Ticket");
    expect(message?.html).toMatch(/href="https?:\/\/[^"]+\/ticket\/[^"]+"/);
    expect(message?.html).not.toContain("Your ticket is ready.");

    as(ownerId);
    const result = await saveEmailTemplate({ organisationSlug: orgSlug, kind: "registration-confirmed", html: onlyTested, subject: "Hi {{event}}" });
    expect(result.ok).toBe(false);
    expect(result.issues?.filter((issue) => issue.severity === "error").map((issue) => issue.message).join("\n")).toMatch(/must show \{\{ticketUrl\}\}, not only test it/);

    // Fixed: shown inside its own condition, it is used again and no longer flagged.
    expect((await saveEmailTemplate({ organisationSlug: orgSlug, kind: "registration-confirmed", html: '{{#if ticketUrl}}<p id="own-condition"><a href="{{ticketUrl}}">Ticket</a></p>{{/if}}', subject: "Hi {{event}}" })).ok).toBe(true);
    expect((await listOrganisationEmailTemplates(orgId)).find((row) => row.id === "registration-confirmed")?.needsAttention).toBe(false);
    await guestTicket(eventId, `guest-s-${suffix}@example.test`);
    const [fixed] = await deliverAndTake();
    expect(fixed?.html).toContain('id="own-condition"');
    expect(fixed?.html).toMatch(/href="https?:\/\/[^"]+\/ticket\/[^"]+"/);
  });

  it("previews a draft with sample values", async () => {
    as(ownerId);
    const result = await previewEmailTemplate({ organisationSlug: orgSlug, kind: "results-published", html: '<p>{{greeting}}</p><a href="{{resultsUrl}}">Results</a>', subject: "Out: {{event}}" });
    if (!result.ok) throw new Error(result.error);
    expect(result.data?.email?.subject).toBe("Out: Community Tech Meetup");
    expect(result.data?.email?.html).toContain('id="org-layout"');
    expect(result.data?.email?.html).toContain("Hello Priya,");
    expect(result.data?.email?.html).toContain("background: #0055AA");
  });

  it("sends a test only to the member's own verified address", async () => {
    as(adminId);
    expect(await sendEmailTemplateTest({ organisationSlug: orgSlug, kind: "event-invite", html: '<a href="{{eventUrl}}">Go</a>', subject: "Hi" })).toMatchObject({ ok: false, error: expect.stringMatching(/Verify/) });
    as(ownerId);
    const result = await sendEmailTemplateTest({ organisationSlug: orgSlug, kind: "event-invite", html: '<a href="{{eventUrl}}">Go</a>', subject: "Invite to {{event}}" });
    expect(result).toMatchObject({ ok: true, data: { to: `owner-${suffix}@example.test` } });
    const [message] = await deliverAndTake();
    expect(message?.to).toBe(`owner-${suffix}@example.test`);
    expect(message?.subject).toBe("[Test] Invite to Community Tech Meetup");
    expect(await prisma.auditEvent.count({ where: { organisationId: orgId, action: "EMAIL_TEMPLATE_TEST_SENT" } })).toBe(1);
  });

  it("resets to Yuyu's design and records it", async () => {
    as(ownerId);
    expect((await resetEmailTemplate({ organisationSlug: orgSlug, kind: "registration-confirmed" })).ok).toBe(true);
    expect((await resetEmailTemplate({ organisationSlug: orgSlug, kind: "layout" })).ok).toBe(true);
    expect(await prisma.organisationEmailTemplate.count({ where: { organisationId: orgId } })).toBe(0);
    expect(await prisma.auditEvent.count({ where: { organisationId: orgId, action: "EMAIL_TEMPLATE_RESET" } })).toBe(2);
    await guestTicket(eventId, `guest-d-${suffix}@example.test`);
    const [message] = await deliverAndTake();
    expect(message?.subject).toBe(`RSVP Confirmed: Meetup meetup-${suffix}`);
  });

  it("deletes an organisation's templates with the organisation", async () => {
    const temp = await prisma.organisation.create({ data: { name: `Temp ${suffix}`, slug: `temp-${suffix}`, emailTemplates: { create: { kind: "layout", html: "<div>{{content}}</div>" } } } });
    await prisma.organisation.delete({ where: { id: temp.id } });
    expect(await prisma.organisationEmailTemplate.count({ where: { organisationId: temp.id } })).toBe(0);
  });

  it("rejects malformed rows in the database itself", async () => {
    await expect(prisma.organisationEmailTemplate.create({ data: { organisationId: orgId, kind: "Bad Kind!", html: "<p>x</p>" } })).rejects.toThrow();
    await expect(prisma.organisationEmailTemplate.create({ data: { organisationId: orgId, kind: "layout", html: "<p>x</p>", accentColor: "red" } })).rejects.toThrow();
    await expect(prisma.organisationEmailTemplate.create({ data: { organisationId: orgId, kind: "layout", html: "" } })).rejects.toThrow();
  });
});
