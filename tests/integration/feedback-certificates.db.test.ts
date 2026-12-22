import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EventPrivacyType, EventStatus, RsvpStatus } from "@prisma/client";

const mail = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/lib/email", async (original) => ({ ...await original<typeof import("@/lib/email")>(), sendFeedbackCertificateEmail: mail.send }));

import { prisma } from "@/lib/db";
import { claimFeedbackCertificate, submitFeedback } from "@/lib/feedback";
import { readFeedbackCertificateClaim, signFeedbackCertificateClaim } from "@/lib/feedbackCertificateClaim";
import { deliverFeedbackCertificateMail } from "@/lib/feedbackCertificateMail";

/*
 * Certificate-mode feedback (docs/SECURITY.md, "Data privacy"). Knowing an
 * attendee's e-mail address is not an identity: it never returns their named
 * certificate, never says whether the address registered, and never links the
 * answers to their registration. The certificate comes at once only with the
 * guest's personal feedback link (ticket token) or their own signed-in
 * registration; for a typed address, the registration's own inbox receives a
 * link to claim it.
 */

const suffix = randomUUID().replace(/-/g, "").slice(0, 16);
const orgSlug = `fb-cert-${suffix}`;
const eventSlug = `cert-${suffix}`;
const guestEmail = `fb-guest-${suffix}@example.test`;
const accountEmail = `fb-account-${suffix}@example.test`;
let organisationId = "";
let formId = "";
let accountUserId = "";
const rsvps = { guest: { id: "", token: "" }, account: { id: "", token: "" } };

const answers = { comment: "Useful" };
const submit = (extra: Record<string, unknown>, viewerUserId: string | null = null) => submitFeedback({ orgSlug, eventSlug, answers, ...extra }, { viewerUserId });
const linkedTo = (rsvpId: string) => prisma.eventFeedbackResponse.count({ where: { rsvpId } });
const queued = () => prisma.outboxMessage.findMany({ where: { kind: "feedback-certificate" }, orderBy: { createdAt: "asc" } })
  .then((rows) => rows.filter((row) => [rsvps.guest.id, rsvps.account.id].includes((row.payload as { rsvpId?: string }).rsvpId ?? "")));

describe.sequential("certificate feedback is bound to a capability the guest holds", () => {
  beforeAll(async () => {
    organisationId = (await prisma.organisation.create({ data: { name: "Feedback certificates", slug: orgSlug } })).id;
    accountUserId = (await prisma.user.create({ data: { name: "Alice Account", email: accountEmail, emailVerified: new Date() } })).id;
    const event = await prisma.event.create({
      data: {
        organisationId, title: "Certificate event", slug: eventSlug, timezone: "UTC",
        startDateTime: new Date("2030-01-01T10:00:00Z"), endDateTime: new Date("2030-01-01T11:00:00Z"),
        status: EventStatus.PUBLISHED, privacyType: EventPrivacyType.PUBLIC, page: { create: { isPublished: true } },
        feedbackForm: { create: { isOpen: true, certificateEnabled: true, fields: { create: [{ key: "comment", label: "Comment", type: "TEXTAREA", required: true, sortOrder: 1 }] } } },
      },
      include: { feedbackForm: true },
    });
    formId = event.feedbackForm!.id;
    // A confirmed guest who never checked in, and a confirmed account holder.
    const guest = await prisma.rSVP.create({ data: { eventId: event.id, attendeeKey: `guest:${guestEmail}`, guestEmail, guestName: "Victoria Guest", status: RsvpStatus.CONFIRMED } });
    const account = await prisma.rSVP.create({ data: { eventId: event.id, attendeeKey: `user:${accountUserId}`, userId: accountUserId, status: RsvpStatus.CONFIRMED } });
    rsvps.guest = { id: guest.id, token: guest.checkInToken };
    rsvps.account = { id: account.id, token: account.checkInToken };
  });

  beforeEach(() => mail.send.mockReset());

  afterAll(async () => {
    await prisma.outboxMessage.deleteMany({ where: { id: { in: (await queued()).map((row) => row.id) } } });
    if (organisationId) await prisma.organisation.delete({ where: { id: organisationId } });
    if (accountUserId) await prisma.user.delete({ where: { id: accountUserId } });
    await prisma.$disconnect();
  });

  it("does not hand a guest's named certificate to someone who only knows the address", async () => {
    const result = await submit({ email: guestEmail });
    expect(result).toEqual({ ok: true, data: { certificateToken: null } });
  });

  it("never stores typed-address answers as an account holder's own response", async () => {
    await submit({ email: accountEmail.toUpperCase(), answers: { comment: "written by someone else" } });
    await expect(linkedTo(rsvps.account.id)).resolves.toBe(0);
    await expect(linkedTo(rsvps.guest.id)).resolves.toBe(0);
  });

  it("answers a registered and an unknown address exactly alike", async () => {
    const unknown = await submit({ email: `fb-nobody-${suffix}@example.test` });
    const known = await submit({ email: guestEmail });
    expect(known).toEqual(unknown);
  });

  it("queues the certificate link only for a registered address, to that registration's own address, once while it is unclaimed", async () => {
    const rows = await queued();
    expect(rows.length).toBeGreaterThan(0);
    // The guest's address was typed twice; the second time the first link was still unclaimed.
    expect(rows.filter((row) => (row.payload as { rsvpId: string }).rsvpId === rsvps.guest.id)).toHaveLength(1);
    for (const row of rows) {
      const payload = row.payload as { to: string; rsvpId: string; responseId: string };
      expect(payload.to.toLowerCase()).toBe(payload.rsvpId === rsvps.guest.id ? guestEmail : accountEmail);
      // The queue holds ids only, never a usable link.
      expect(Object.keys(payload).sort()).toEqual(["responseId", "rsvpId", "to"]);
    }
  });

  it("lets the owner of the inbox claim the certificate, linking that one response", async () => {
    const [row] = (await queued()).filter((entry) => (entry.payload as { rsvpId: string }).rsvpId === rsvps.guest.id);
    await expect(deliverFeedbackCertificateMail(row!.payload, "<test@outbox.invalid>")).resolves.toBe("sent");
    const claimPath = mail.send.mock.calls[0]![0].claimPath as string;
    expect(claimPath).toMatch(new RegExp(`^/${orgSlug}/${eventSlug}/feedback/certificate\\?c=`));
    const claim = decodeURIComponent(claimPath.split("?c=")[1]!);
    expect(readFeedbackCertificateClaim(claim)).toMatchObject({ rsvpId: rsvps.guest.id });

    const claimed = await claimFeedbackCertificate(claim);
    expect(claimed).toMatchObject({ ok: true, data: { certificateToken: expect.stringMatching(/^[a-f0-9]{64}$/) } });
    await expect(linkedTo(rsvps.guest.id)).resolves.toBe(1);
    // The same link again returns the same certificate; a claimed response is not mailed again.
    await expect(claimFeedbackCertificate(claim)).resolves.toEqual(claimed);
    await expect(deliverFeedbackCertificateMail(row!.payload, "<test@outbox.invalid>")).resolves.toBe("drop");
    // Once claimed, the address can be sent a new link.
    await submit({ email: guestEmail });
    expect((await queued()).filter((entry) => (entry.payload as { rsvpId: string }).rsvpId === rsvps.guest.id)).toHaveLength(2);
  });

  it("refuses a tampered, foreign or expired claim", async () => {
    const response = await prisma.eventFeedbackResponse.create({ data: { formId, answers: { create: [{ fieldKey: "comment", fieldLabel: "Comment", fieldType: "TEXTAREA", valueText: "anonymous" }] } } });
    const valid = signFeedbackCertificateClaim({ responseId: response.id, rsvpId: rsvps.account.id });
    const [payload, signature] = valid.split(".");
    const forged = `${Buffer.from(JSON.stringify({ r: response.id, v: rsvps.guest.id, e: Date.now() + 60_000 })).toString("base64url")}.${signature}`;
    const expired = signFeedbackCertificateClaim({ responseId: response.id, rsvpId: rsvps.account.id }, Date.now() - 15 * 86_400_000);
    for (const claim of [forged, `${payload}.${"A".repeat(signature!.length)}`, expired, "", null]) {
      await expect(claimFeedbackCertificate(claim)).resolves.toMatchObject({ ok: false });
    }
    await expect(prisma.eventFeedbackResponse.findUniqueOrThrow({ where: { id: response.id } })).resolves.toMatchObject({ rsvpId: null, certificateToken: null });
  });

  it("issues the certificate at once from a personal feedback link", async () => {
    const result = await submit({ ticketToken: rsvps.guest.token });
    expect(result).toMatchObject({ ok: true, data: { certificateToken: expect.stringMatching(/^[a-f0-9]{64}$/) } });
    const token = (result as { data: { certificateToken: string } }).data.certificateToken;
    await expect(prisma.eventFeedbackResponse.findUniqueOrThrow({ where: { certificateToken: token } })).resolves.toMatchObject({ rsvpId: rsvps.guest.id });
  });

  it("issues the certificate at once for the signed-in viewer's own registration", async () => {
    const result = await submit({ email: guestEmail }, accountUserId);
    expect(result).toMatchObject({ ok: true, data: { certificateToken: expect.stringMatching(/^[a-f0-9]{64}$/) } });
    await expect(linkedTo(rsvps.account.id)).resolves.toBe(1);
  });

  it("with \"only for guests who checked in\", keeps an identified guest's feedback without a certificate and mails nothing for a typed address", async () => {
    await prisma.eventFeedbackForm.update({ where: { id: formId }, data: { certificateRequiresCheckIn: true } });
    const before = (await queued()).length;
    const linkedBefore = await linkedTo(rsvps.guest.id);
    await expect(submit({ ticketToken: rsvps.guest.token, answers: { comment: "kept" } })).resolves.toEqual({ ok: true, data: { certificateToken: null, certificateNotice: "checked-in-only" } });
    await expect(prisma.eventFeedbackAnswer.count({ where: { valueText: "kept", response: { formId, rsvpId: null } } })).resolves.toBe(1);
    await expect(linkedTo(rsvps.guest.id)).resolves.toBe(linkedBefore);
    await expect(submit({ email: guestEmail })).resolves.toEqual({ ok: true, data: { certificateToken: null } });
    await expect(queued()).resolves.toHaveLength(before);
    await prisma.rSVP.update({ where: { id: rsvps.guest.id }, data: { checkedInAt: new Date() } });
    await expect(submit({ ticketToken: rsvps.guest.token })).resolves.toMatchObject({ ok: true, data: { certificateToken: expect.any(String) } });
    await prisma.eventFeedbackForm.update({ where: { id: formId }, data: { certificateRequiresCheckIn: false } });
  });

  it("never mints a certificate token for a response created without one", async () => {
    const response = await prisma.eventFeedbackResponse.create({ data: { formId } });
    expect(response).toMatchObject({ rsvpId: null, certificateToken: null });
  });
});
