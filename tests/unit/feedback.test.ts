import { beforeEach, describe, expect, it, vi } from "vitest";
import { EventPrivacyType, EventStatus, RegistrationFieldType, RsvpStatus } from "@prisma/client";

const mocks = vi.hoisted(() => ({
  eventFind: vi.fn(),
  formFind: vi.fn(),
  rsvpFind: vi.fn(),
  rsvpFindUnique: vi.fn(),
  responseCreate: vi.fn(),
  rsvpFindMany: vi.fn(),
  transaction: vi.fn(),
  query: vi.fn(),
  outboxCreate: vi.fn(),
  outboxFind: vi.fn(),
  responseCount: vi.fn(),
  rateLimit: vi.fn(),
}));

// lib/publicEventAccess imports the Auth.js entry point; submitFeedback takes the viewer explicitly.
vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/lib/rateLimit", () => ({ checkRateLimitById: mocks.rateLimit }));
// A signed-in viewer of a public event is never an organiser preview here.
vi.mock("@/lib/eventAccess", () => ({ canAccessEvent: async () => false }));
vi.mock("@/lib/db", () => ({ prisma: {
  event: { findFirst: mocks.eventFind },
  rSVP: { findFirst: mocks.rsvpFind, findUnique: mocks.rsvpFindUnique },
  outboxMessage: { create: mocks.outboxCreate, findMany: mocks.outboxFind },
  eventFeedbackResponse: { count: mocks.responseCount },
  $transaction: mocks.transaction,
} }));

const tx = {
  $queryRaw: mocks.query,
  event: { findUnique: vi.fn() },
  eventFeedbackForm: { findUnique: mocks.formFind },
  rSVP: { findFirst: mocks.rsvpFind, findMany: mocks.rsvpFindMany },
  eventFeedbackResponse: { create: mocks.responseCreate },
};

import { submitFeedback } from "@/lib/feedback";

const publicEvent = { id: "event_1", organisationId: "org_1", status: EventStatus.PUBLISHED, privacyType: EventPrivacyType.PUBLIC, page: { isPublished: true }, feedbackForm: { id: "form_1" } };
const commentField = { id: "field_1", key: "comment", label: "Comment", type: RegistrationFieldType.TEXTAREA, required: true, options: null };
const certificateForm = { id: "form_1", isOpen: true, certificateEnabled: true, certificateRequiresCheckIn: false, fields: [commentField] };
const ticketToken = "t".repeat(43);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.eventFind.mockResolvedValue(publicEvent);
  mocks.rsvpFind.mockResolvedValue(null);
  mocks.rsvpFindMany.mockResolvedValue([]);
  mocks.rateLimit.mockResolvedValue(true);
  mocks.outboxCreate.mockResolvedValue({ id: "outbox_1" });
  mocks.rsvpFindUnique.mockResolvedValue({ event: { organisationId: "org_1" }, eventInstance: null });
  mocks.outboxFind.mockResolvedValue([]);
  mocks.responseCount.mockResolvedValue(0);
  tx.event.findUnique.mockResolvedValue({ status: EventStatus.PUBLISHED });
  mocks.formFind.mockResolvedValue({ id: "form_1", isOpen: true, certificateEnabled: false, fields: [commentField] });
  mocks.responseCreate.mockResolvedValue({ id: "response_1" });
  mocks.transaction.mockImplementation(async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx));
});

describe("feedback privacy and validation", () => {
  it("snapshots the certificate design in the locked submission transaction", async () => {
    const certificateTemplate = { backgroundKey: "organisations/org/certificate-backgrounds/example.webp", font: "serif" };
    mocks.formFind.mockResolvedValue({ ...certificateForm, certificateTemplate });
    mocks.rsvpFind.mockResolvedValue({ id: "rsvp_1", status: RsvpStatus.CONFIRMED, checkedInAt: null });
    await submitFeedback({ orgSlug: "org", eventSlug: "event", ticketToken, answers: { comment: "Useful" } });
    expect(mocks.responseCreate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ certificateTemplate }) }));
  });
  it("uses the privacy mode read under the form lock and ignores identity in anonymous mode", async () => {
    const result = await submitFeedback({ orgSlug: "org", eventSlug: "event", email: "person@example.test", answers: { comment: "Useful" } });
    expect(result).toEqual({ ok: true, data: { certificateToken: null } });
    expect(mocks.rsvpFind).not.toHaveBeenCalled();
    expect(mocks.responseCreate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ rsvpId: null, certificateToken: null }) }));
  });

  it("links the registration of a personal feedback link and issues a 256-bit certificate capability", async () => {
    mocks.formFind.mockResolvedValue(certificateForm);
    mocks.rsvpFind.mockResolvedValue({ id: "rsvp_1", status: RsvpStatus.CONFIRMED, checkedInAt: null });
    const result = await submitFeedback({ orgSlug: "org", eventSlug: "event", ticketToken, answers: { comment: "Useful" } });
    expect(result).toMatchObject({ ok: true, data: { certificateToken: expect.stringMatching(/^[a-f0-9]{64}$/) } });
    expect(mocks.rsvpFind).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ eventId: "event_1", checkInToken: ticketToken, status: "CONFIRMED" }) }));
    expect(mocks.responseCreate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ rsvpId: "rsvp_1", certificateToken: expect.stringMatching(/^[a-f0-9]{64}$/) }) }));
  });

  it("links the signed-in viewer's own registration, never a typed address", async () => {
    mocks.formFind.mockResolvedValue(certificateForm);
    mocks.rsvpFind.mockResolvedValue({ id: "rsvp_own", status: RsvpStatus.CONFIRMED, checkedInAt: null });
    const result = await submitFeedback({ orgSlug: "org", eventSlug: "event", email: "someone-else@example.test", answers: { comment: "Useful" } }, { viewerUserId: "user_1" });
    expect(result).toMatchObject({ ok: true, data: { certificateToken: expect.stringMatching(/^[a-f0-9]{64}$/) } });
    expect(mocks.rsvpFind).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ eventId: "event_1", userId: "user_1", passId: null, status: "CONFIRMED" }) }));
    expect(mocks.responseCreate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ rsvpId: "rsvp_own" }) }));
  });

  it("keeps the feedback of an identified guest who has not checked in, without a certificate, and says why", async () => {
    mocks.formFind.mockResolvedValue({ ...certificateForm, certificateRequiresCheckIn: true });
    mocks.rsvpFind.mockResolvedValue({ id: "rsvp_1", status: RsvpStatus.CONFIRMED, checkedInAt: null });
    const result = await submitFeedback({ orgSlug: "org", eventSlug: "event", ticketToken, answers: { comment: "Useful" } });
    expect(result).toEqual({ ok: true, data: { certificateToken: null, certificateNotice: "checked-in-only" } });
    expect(mocks.responseCreate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ rsvpId: null, certificateToken: null }) }));
  });

  it("answers every typed address alike, stores the answers without identity and mails a link only to a registration's own address", async () => {
    mocks.formFind.mockResolvedValue(certificateForm);
    const unknown = await submitFeedback({ orgSlug: "org", eventSlug: "event", email: "nobody@example.test", answers: { comment: "x" } });
    mocks.rsvpFind.mockResolvedValueOnce({ id: "rsvp_1", status: RsvpStatus.CONFIRMED, checkedInAt: null, guestEmail: "Guest@Example.test", user: null });
    const known = await submitFeedback({ orgSlug: "org", eventSlug: "event", email: "guest@example.test", answers: { comment: "x" } });
    expect(known).toEqual(unknown);
    expect(known).toEqual({ ok: true, data: { certificateToken: null } });
    for (const call of mocks.responseCreate.mock.calls) expect(call[0]).toMatchObject({ data: { rsvpId: null, certificateToken: null } });
    expect(mocks.rateLimit).toHaveBeenCalledTimes(2);
    expect(mocks.outboxCreate).toHaveBeenCalledTimes(1);
    expect(mocks.outboxCreate).toHaveBeenCalledWith({ data: { kind: "feedback-certificate", payload: { to: "Guest@Example.test", responseId: "response_1", rsvpId: "rsvp_1" }, organisationId: "org_1" } });
    // The pending-link check runs for every address, registered or not.
    expect(mocks.outboxFind).toHaveBeenCalledTimes(2);
  });

  it("sends no new certificate link while one sent in the last day is unclaimed", async () => {
    mocks.formFind.mockResolvedValue(certificateForm);
    mocks.rsvpFind.mockResolvedValueOnce({ id: "rsvp_1", status: RsvpStatus.CONFIRMED, checkedInAt: null, guestEmail: "guest@example.test", user: null });
    mocks.outboxFind.mockResolvedValue([{ payload: { to: "guest@example.test", responseId: "response_0", rsvpId: "rsvp_1" } }]);
    mocks.responseCount.mockResolvedValue(1);
    await expect(submitFeedback({ orgSlug: "org", eventSlug: "event", email: "guest@example.test", answers: { comment: "x" } })).resolves.toEqual({ ok: true, data: { certificateToken: null } });
    expect(mocks.outboxCreate).not.toHaveBeenCalled();
    expect(mocks.rateLimit).not.toHaveBeenCalled();
  });

  it("caps certificate links per mailbox and event", async () => {
    mocks.formFind.mockResolvedValue(certificateForm);
    mocks.rsvpFind.mockResolvedValueOnce({ id: "rsvp_1", status: RsvpStatus.CONFIRMED, checkedInAt: null, guestEmail: "guest@example.test", user: null });
    mocks.rateLimit.mockResolvedValue(false);
    await submitFeedback({ orgSlug: "org", eventSlug: "event", email: "guest@example.test", answers: { comment: "x" } });
    expect(mocks.rateLimit).toHaveBeenCalledWith("certificateMail", expect.stringMatching(/^mail:[a-f0-9]{32}:event_1$/));
    expect(mocks.outboxCreate).not.toHaveBeenCalled();
  });

  it("answers an event the caller may not see exactly like an event that does not exist, before any lock or write", async () => {
    const body = { orgSlug: "org", eventSlug: "event", answers: { comment: "Useful" } };
    mocks.eventFind.mockResolvedValue(null);
    const missing = await submitFeedback(body);
    expect(missing).toEqual({ ok: false, error: "Feedback is not open for this event." });
    for (const hidden of [
      { ...publicEvent, privacyType: EventPrivacyType.INVITE_ONLY },
      { ...publicEvent, page: { isPublished: false } },
      { ...publicEvent, page: null },
    ]) {
      mocks.eventFind.mockResolvedValue(hidden);
      await expect(submitFeedback(body)).resolves.toEqual(missing);
      await expect(submitFeedback(body, { viewerUserId: null })).resolves.toEqual(missing);
    }
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.responseCreate).not.toHaveBeenCalled();
  });

  it("rejects unknown fields and amplification through oversized multi-select arrays", async () => {
    await expect(submitFeedback({ orgSlug: "org", eventSlug: "event", answers: { comment: "Okay", smuggled: "value" } }))
      .resolves.toEqual({ ok: false, error: "The feedback form has changed. Reload and try again." });
    mocks.formFind.mockResolvedValue({ id: "form_1", isOpen: true, certificateEnabled: false, fields: [{ ...commentField, type: RegistrationFieldType.MULTI_SELECT, options: ["A"] }] });
    await expect(submitFeedback({ orgSlug: "org", eventSlug: "event", answers: { comment: Array.from({ length: 51 }, () => "A") } }))
      .resolves.toEqual({ ok: false, error: "Comment has too many or invalid options." });
    expect(mocks.responseCreate).not.toHaveBeenCalled();
  });
});
