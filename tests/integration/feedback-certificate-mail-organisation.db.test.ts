import { randomUUID } from "node:crypto";
import { EventPrivacyType, EventStatus, RsvpStatus } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { prisma } from "@/lib/db";
import { enqueueFeedbackCertificateMail, FEEDBACK_CERTIFICATE_OUTBOX_KIND } from "@/lib/feedbackCertificateMail";

const suffix = randomUUID().replaceAll("-", "");
let organisationId = "";
let rsvpId = "";

describe("certificate mail organisation", () => {
  beforeAll(async () => {
    const organisation = await prisma.organisation.create({ data: { name: `Cert ${suffix}`, slug: `cert-${suffix}` } });
    organisationId = organisation.id;
    const event = await prisma.event.create({ data: {
      organisationId,
      title: `Cert ${suffix}`,
      slug: `cert-${suffix}`,
      startDateTime: new Date("2020-01-01T10:00:00.000Z"),
      endDateTime: new Date("2020-01-01T12:00:00.000Z"),
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      page: { create: { isPublished: true } },
    } });
    const email = `guest-${suffix}@example.test`;
    rsvpId = (await prisma.rSVP.create({ data: { eventId: event.id, guestName: "Guest", guestEmail: email, attendeeKey: `guest:${email}`, status: RsvpStatus.CONFIRMED } })).id;
  });

  afterAll(async () => {
    await prisma.outboxMessage.deleteMany({ where: { kind: FEEDBACK_CERTIFICATE_OUTBOX_KIND, organisationId } });
    if (organisationId) await prisma.organisation.delete({ where: { id: organisationId } });
  });

  it("records the registration's organisation, so the mail takes turns like other organisation mail", async () => {
    const message = await enqueueFeedbackCertificateMail(prisma, { to: `guest-${suffix}@example.test`, responseId: `resp${suffix.slice(0, 20)}`, rsvpId });
    expect(message.organisationId).toBe(organisationId);
  });
});
