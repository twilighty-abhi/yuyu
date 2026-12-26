import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TemplateValue } from "@/lib/emailTemplates/engine";

/*
 * Every organisation email sender asks for the organisation's design
 * (docs/EMAIL_TEMPLATES.md) with the right kind and every value that kind
 * requires, and sends what it gets back, keeping attachments. The store is
 * replaced by the real composer with Yuyu's Standard layout and content, so
 * the values each sender passes are rendered exactly as at delivery.
 */

const mocks = vi.hoisted(() => ({ sendMail: vi.fn(), calls: [] as Array<{ organisationId: string | null | undefined; kind: string; values: Record<string, TemplateValue> }> }));
vi.mock("@/lib/email/transporter", () => ({
  getEmailTransport: vi.fn().mockResolvedValue({ transporter: { sendMail: mocks.sendMail }, from: "Yuyu <noreply@example.test>" }),
}));
vi.mock("@/lib/emailTemplates/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/emailTemplates/store")>();
  const { composeTemplatedEmail } = await import("@/lib/emailTemplates/render");
  return {
    ...actual,
    organisationEmail: async (organisationId: string | null | undefined, kind: Parameters<typeof composeTemplatedEmail>[0]["kind"], values: Record<string, TemplateValue>) => {
      mocks.calls.push({ organisationId, kind, values });
      if (!organisationId) return null;
      return composeTemplatedEmail({
        kind,
        content: null,
        layout: { html: '<html><body><div id="org-layout">{{content}}</div></body></html>' },
        context: { organisation: "Riverside Makers", organisationUrl: "https://events.example.test/riverside", organisationLogoUrl: null, platformName: "Yuyu Events", platformHeader: "", platformFooter: "", accentColor: "#0055aa" },
        values,
      });
    },
  };
});

import { RsvpStatus } from "@prisma/client";
import {
  sendApprovalNotification,
  sendAttendanceCheckEmail,
  sendEventInvitation,
  sendFeedbackCertificateEmail,
  sendGroupBookingEmail,
  sendResultsPublishedEmail,
  sendRSVPConfirmation,
  sendSubmissionLinkEmail,
  sendSubmissionReceivedEmail,
  sendTeamCreatedEmail,
  sendTeamMemberAddedEmail,
} from "@/lib/email";
import { sendRegistrationSignInEmail } from "@/lib/email/registrationSignIn";
import { sendFollowerConfirmEmail, sendFollowerNewEventEmail } from "@/lib/email/followers";
import { sendSponsorPortalInviteEmail, sendSponsorShareKitEmail } from "@/lib/email/sponsorPortal";
import { sendSpeakerPortalInviteEmail, sendSpeakerShareKitEmail } from "@/lib/email/speakerPortal";
import { sendCrewShiftChangeEmail, sendCrewShiftScheduleEmail } from "@/lib/email/crewShifts";
import { emailTemplateKind, isEmailTemplateKind, variableTypes } from "@/lib/emailTemplates/catalog";

const base = { to: "guest@example.test", eventTitle: "Launch <night>", messageId: "<stable@outbox.invalid>", organisationId: "org_1" };
const calendarEvent = { startDateTime: new Date("2031-01-01T10:00:00.000Z"), endDateTime: new Date("2031-01-01T12:00:00.000Z"), timezone: "UTC", location: "Hall A" };

const cases: Array<[string, string, () => Promise<void>]> = [
  ["confirmed", "registration-confirmed", () => sendRSVPConfirmation({ ...base, status: RsvpStatus.CONFIRMED, checkInToken: "ticket-token", recipientName: "Asha", calendarEvent, children: [{ name: "Ravi", status: RsvpStatus.CONFIRMED, checkInToken: "child-token" }] })],
  ["waitlisted", "registration-waitlisted", () => sendRSVPConfirmation({ ...base, status: RsvpStatus.WAITLISTED, checkInToken: "ticket-token" })],
  ["pending", "registration-pending", () => sendRSVPConfirmation({ ...base, status: RsvpStatus.PENDING_APPROVAL, checkInToken: "ticket-token", teamName: "Owls" })],
  ["crew", "crew-ticket", () => sendRSVPConfirmation({ ...base, status: RsvpStatus.CONFIRMED, checkInToken: "ticket-token", crew: true, calendarEvent })],
  ["staff pass", "sponsor-staff-pass", () => sendRSVPConfirmation({ ...base, status: RsvpStatus.CONFIRMED, checkInToken: "ticket-token", staffPassSponsor: "Acme <Robotics>", calendarEvent })],
  ["declined", "registration-declined", () => sendApprovalNotification({ ...base, approved: false, recipientName: "Asha", alsoFor: ["Ravi", "Mo"] })],
  ["invite", "event-invite", () => sendEventInvitation({ ...base, organisationName: "Riverside", orgSlug: "riverside", eventSlug: "launch" })],
  ["sign-in", "registration-sign-in", () => sendRegistrationSignInEmail({ ...base, eventPath: "/riverside/launch" })],
  ["attendance", "attendance-check", () => sendAttendanceCheckEmail({ ...base, organisationName: "Riverside", startDateTime: calendarEvent.startDateTime, timezone: "UTC", location: "Hall A", attendPath: `/attend/${"A".repeat(43)}`, reminder: true })],
  ["team created", "team-created", () => sendTeamCreatedEmail({ ...base, teamName: "Owls", managePath: "/team/manage/t", joinPath: "/riverside/launch/join/j", reason: "reset" })],
  ["team member", "team-member-added", () => sendTeamMemberAddedEmail({ ...base, teamName: "Owls", status: RsvpStatus.WAITLISTED, checkInToken: "ticket-token", addedByName: "Sam" })],
  ["group booking", "group-booking", () => sendGroupBookingEmail({ ...base, groupTitle: "Science weekend", reason: "lost", managePath: "/pass/manage/m", printPath: "/pass/print/a,b", passes: [{ name: "Asha", passPath: "/pass/a", events: [{ title: "Main entry", when: "Sat 9:00", status: RsvpStatus.CONFIRMED }] }] })],
  ["submission received", "submission-received", () => sendSubmissionReceivedEmail({ ...base, projectTitle: "Bin Buddy", eventPath: "/riverside/launch" })],
  ["submission link", "submission-link", () => sendSubmissionLinkEmail({ ...base, submitPath: "/submit/s" })],
  ["results", "results-published", () => sendResultsPublishedEmail({ ...base, resultsPath: "/riverside/launch/results" })],
  ["certificate", "feedback-certificate", () => sendFeedbackCertificateEmail({ ...base, claimPath: "/riverside/launch/certificate/c" })],
  ["follow confirm", "follower-confirm", () => sendFollowerConfirmEmail({ ...base, organisationName: "Riverside", organisationPath: "/riverside", confirmPath: `/follow/confirm/${"A".repeat(43)}` })],
  ["follower new event", "follower-new-event", () => sendFollowerNewEventEmail({ ...base, organisationName: "Riverside", organisationPath: "/riverside", eventPath: "/riverside/launch", startDateTime: calendarEvent.startDateTime, endDateTime: calendarEvent.endDateTime, timezone: "UTC", location: "Hall A" })],
  ["sponsor portal", "sponsor-portal-invite", () => sendSponsorPortalInviteEmail({ ...base, sponsorName: "Acme <Robotics>", portalPath: `/sponsor/${"A".repeat(43)}`, portalClosesOn: "1 April 2031", recipientName: "Asha" })],
  ["sponsor share kit", "sponsor-share-kit", () => sendSponsorShareKitEmail({ ...base, sponsorName: "Acme", kitLink: "https://events.example.test/riverside/launch?utm_source=sponsor", postText: "We are proud partners", images: { square: "https://events.example.test/a", story: "https://events.example.test/b", landscape: "https://events.example.test/c" } })],
  ["speaker ticket", "speaker-ticket", () => sendRSVPConfirmation({ ...base, status: RsvpStatus.CONFIRMED, checkInToken: "ticket-token", speakerTicket: true, calendarEvent })],
  ["speaker portal", "speaker-portal-invite", () => sendSpeakerPortalInviteEmail({ ...base, portalPath: `/speaker/${"A".repeat(43)}`, portalClosesOn: "1 April 2031", recipientName: "Asha" })],
  ["speaker share kit", "speaker-share-kit", () => sendSpeakerShareKitEmail({ ...base, kitLink: "https://events.example.test/riverside/launch?utm_source=speaker", postText: "I'm speaking", images: { square: "https://events.example.test/a", story: "https://events.example.test/b", landscape: "https://events.example.test/c" } })],
  ["shift schedule", "crew-shift-schedule", () => sendCrewShiftScheduleEmail({ ...base, recipientName: "Asha", ticketPath: "/ticket/ticket-token", shifts: [{ title: "Desk <1>", when: "Sat 9:00 AM – 1:00 PM UTC", role: "Welcome", place: "Hall A" }] })],
  ["shift change", "crew-shift-change", () => sendCrewShiftChangeEmail({ ...base, ticketPath: "/ticket/ticket-token", shift: { title: "Desk", when: "Sat 10:00 AM – 2:00 PM UTC", place: "Hall B" }, changes: ["time", "place"] })],
];

describe("organisation email senders", () => {
  beforeEach(() => {
    mocks.sendMail.mockClear();
    mocks.calls.length = 0;
  });

  it("covers every kind in the catalogue", () => {
    expect(new Set(cases.map(([, kind]) => kind))).toEqual(new Set(["registration-confirmed", "registration-waitlisted", "registration-pending", "registration-declined", "crew-ticket", "registration-sign-in", "event-invite", "attendance-check", "team-created", "team-member-added", "group-booking", "submission-received", "submission-link", "results-published", "feedback-certificate", "crew-shift-schedule", "crew-shift-change", "sponsor-portal-invite", "sponsor-share-kit", "sponsor-staff-pass", "speaker-portal-invite", "speaker-share-kit", "speaker-ticket", "follower-confirm", "follower-new-event"]));
  });

  it.each(cases)("%s asks for its kind with every required value and sends the design", async (_label, kind, send) => {
    await send();
    expect(mocks.calls).toHaveLength(1);
    const call = mocks.calls[0]!;
    expect(call.organisationId).toBe("org_1");
    expect(call.kind).toBe(kind);
    expect(isEmailTemplateKind(call.kind)).toBe(true);
    const types = variableTypes(kind as never);
    for (const name of emailTemplateKind(kind as never).required) {
      // A required link must be absolute; a required block (the shift list) must be there.
      if (types[name] === "url" || types[name] === "secretUrl") expect(String(call.values[name] ?? ""), name).toMatch(/^https?:\/\//);
      else expect(String(call.values[name] ?? "").trim(), name).not.toBe("");
    }
    const message = mocks.sendMail.mock.calls[0]?.[0] as { subject: string; html: string; text: string };
    expect(message.html).toContain('id="org-layout"');
    expect(message.html).not.toContain("Launch <night>");
    expect(message.subject.length).toBeGreaterThan(0);
    expect(message.subject).not.toMatch(/\{\{/);
    expect(message.text).toContain("Riverside Makers");
  });

  it("keeps the calendar invite on a designed confirmation", async () => {
    await cases[0]![2]();
    expect(mocks.sendMail.mock.calls[0]?.[0]).toHaveProperty("icalEvent");
    expect((mocks.sendMail.mock.calls[0]?.[0] as { html: string }).html).toContain("/ticket/child-token");
  });

  it("sends Yuyu's own email without an organisation", async () => {
    await sendResultsPublishedEmail({ ...base, organisationId: null, resultsPath: "/r" });
    expect((mocks.sendMail.mock.calls[0]?.[0] as { html: string }).html).not.toContain("org-layout");
  });

  it("never asks for a design for an approval (only declines have one)", async () => {
    await sendApprovalNotification({ ...base, approved: true });
    expect(mocks.calls).toHaveLength(0);
  });
});
