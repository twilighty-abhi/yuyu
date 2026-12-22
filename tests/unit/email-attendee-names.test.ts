import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ sendMail: vi.fn() }));
vi.mock("@/lib/email/transporter", () => ({
  getEmailTransport: vi.fn().mockResolvedValue({
    transporter: { sendMail: mocks.sendMail },
    from: "Yuyu <noreply@example.test>",
  }),
}));

import { RsvpStatus } from "@prisma/client";
import {
  buildAttendanceCheckEmail,
  sendApprovalNotification,
  sendAttendanceCheckEmail,
  sendResultsPublishedEmail,
  sendRSVPConfirmation,
  sendSubmissionLinkEmail,
  sendSubmissionReceivedEmail,
  sendTeamCreatedEmail,
  sendTeamMemberAddedEmail,
} from "@/lib/email";
import { EMAIL_PERSON_NAME_MAX, emailSafePersonName } from "@/lib/email/personName";
import { renderBroadcastHtml, renderBroadcastTemplate, type BroadcastVariables } from "@/lib/broadcastTemplate";
import { addTeamMemberSchema, isValidAttendeeName, manualRsvpSchema, rsvpGuestSchema, rsvpLoggedInSchema } from "@/lib/validators";

/*
 * A guest registration can be made for an address its author does not own,
 * and the attendee name is free text. No email may carry that text as a
 * greeting, a sender line or a subject when it reads like a message or a link
 * (lib/email/personName.ts); new names with a web address are refused at input.
 */

const HOSTILE_NAMES = [
  "Your Yuyu account is locked. Verify within 24h at www.yuyu-secure-login.example/verify or it will be deleted",
  "Visit www.evil.example",
  "WWW.EVIL.EXAMPLE",
  "ｗｗｗ．evil．example",
  "see https://evil.example",
  "Jo evil.example",
  "claim at bit.ly now",
  "Jo evil\u2024example",
  "Jo evil\u3002example",
  "Jo ev\u200Bil.exam\u200Bple",
  "reply to help@evil.example",
  "Jo evil/login",
  "Jo \\\\server\\share",
  "Call +1 555 010 9999 today",
  "x".repeat(EMAIL_PERSON_NAME_MAX + 1),
];

const REAL_NAMES = [
  "Asha Nair",
  "K.Ramesh",
  "S. Ramesh Kumar",
  "J.R.R. Tolkien",
  "J.R.R.Tolkien",
  "Mary-Jane O'Neil",
  "Dr. Anna Schmidt, Ph.D.",
  "Jean-Luc Picard Jr.",
  "José María de la Cruz",
  "Nguyễn Văn An",
  "王小明",
  "محمد علي",
  "Агент 007",
  "Asha <Admin>",
  "Muthu a/l Rajan",
  "Siti A/P Ahmad",
  "x".repeat(EMAIL_PERSON_NAME_MAX),
];

describe("names an email may show", () => {
  it.each(HOSTILE_NAMES)("drops %j", (name) => {
    expect(emailSafePersonName(name)).toBeNull();
  });

  it.each(REAL_NAMES)("keeps %j", (name) => {
    expect(emailSafePersonName(name)).toBe(name);
  });

  it("cleans control characters and spacing, and treats an empty name as none", () => {
    expect(emailSafePersonName("  Asha\r\n\u0007  Nair\u0000 ")).toBe("Asha Nair");
    for (const empty of [undefined, null, "", "   ", "\u0000\r\n"]) expect(emailSafePersonName(empty)).toBeNull();
  });
});

type Sent = { subject: string; html: string; text: string };
const base = { to: "someone-else@example.test", eventTitle: "Launch night", messageId: "<stable@outbox.invalid>" };

/** Every transactional template that takes an attendee's name, sent with `name` as that name. */
async function sendEveryTemplate(name: string): Promise<Array<[string, Sent]>> {
  mocks.sendMail.mockClear();
  const labels: string[] = [];
  const send = async (label: string, run: () => Promise<void>) => {
    labels.push(label);
    await run();
  };
  await send("rsvp confirmation", () => sendRSVPConfirmation({ ...base, status: RsvpStatus.CONFIRMED, checkInToken: "ticket-token", recipientName: name }));
  await send("rsvp waitlisted", () => sendRSVPConfirmation({ ...base, status: RsvpStatus.WAITLISTED, recipientName: name }));
  await send("crew ticket", () => sendRSVPConfirmation({ ...base, status: RsvpStatus.CONFIRMED, checkInToken: "ticket-token", recipientName: name, crew: true }));
  await send("approved", () => sendApprovalNotification({ ...base, approved: true, recipientName: name }));
  await send("declined", () => sendApprovalNotification({ ...base, approved: false, recipientName: name }));
  for (const reason of ["created", "leader", "reset"] as const) {
    await send(`team ${reason}`, () => sendTeamCreatedEmail({ ...base, teamName: "Night Owls", managePath: "/team/manage/token", joinPath: "/team/join/token", reason, recipientName: name }));
  }
  await send("team member added", () => sendTeamMemberAddedEmail({ ...base, teamName: "Night Owls", status: RsvpStatus.CONFIRMED, checkInToken: "ticket-token", recipientName: name, addedByName: name }));
  await send("submission received", () => sendSubmissionReceivedEmail({ ...base, projectTitle: "Solar kettle", eventPath: "/org/launch", recipientName: name }));
  await send("submission link", () => sendSubmissionLinkEmail({ ...base, submitPath: "/submit/token", recipientName: name }));
  await send("results published", () => sendResultsPublishedEmail({ ...base, resultsPath: "/org/launch/results", recipientName: name }));
  const attendance = { eventTitle: base.eventTitle, organisationName: "Acme", startDateTime: new Date("2030-01-01T10:00:00.000Z"), timezone: "UTC", location: "Hall A", attendPath: `/attend/${"A".repeat(43)}`, recipientName: name };
  await send("attendance check", () => sendAttendanceCheckEmail({ ...attendance, to: base.to }));
  await send("attendance reminder", () => sendAttendanceCheckEmail({ ...attendance, reminder: true, to: base.to }));
  const sent = mocks.sendMail.mock.calls.map(([message], index): [string, Sent] => [labels[index]!, message as Sent]);
  expect(sent).toHaveLength(labels.length);
  return [...sent, ["attendance preview", buildAttendanceCheckEmail(attendance)]];
}

describe("attendee names in transactional email", () => {
  beforeEach(() => vi.clearAllMocks());

  it.each(HOSTILE_NAMES.slice(0, 6))("never prints %j in any template, subject or body", async (name) => {
    // What a reader, or a mail client looking for something to link, would pick out of the name.
    const fragments = [name, ...name.split(/\s+/).filter((word) => /evil|secure-login|locked/i.test(word))];
    for (const [label, message] of await sendEveryTemplate(name)) {
      for (const part of [message.subject, message.html, message.text]) {
        for (const fragment of fragments) expect(part, label).not.toContain(fragment);
      }
      expect(message.text, label).toContain("\nHello,\n");
      expect(message.html, label).toContain("Hello,");
      expect(message.html, label).not.toMatch(/Hello [^,<]+,/);
    }
  });

  it("names the leader in a team-member email only when the name reads like one", async () => {
    const member = { ...base, teamName: "Night Owls", status: RsvpStatus.CONFIRMED, checkInToken: "ticket-token", recipientName: "Ravi" };
    await sendTeamMemberAddedEmail({ ...member, addedByName: "Asha Nair" });
    await sendTeamMemberAddedEmail({ ...member, addedByName: "Security team at www.evil.example" });
    const [named, neutral] = mocks.sendMail.mock.calls.map(([message]) => message as Sent);
    expect(named!.text).toContain("Asha Nair added you to team");
    expect(neutral!.text).toContain("Your team leader added you to team");
    expect(neutral!.html).toContain("Your team leader added you to team");
    expect(`${neutral!.subject}${neutral!.html}${neutral!.text}`).not.toContain("evil");
  });

  it("still greets a real name, escaped", async () => {
    for (const [label, message] of await sendEveryTemplate("Asha <Admin>")) {
      expect(message.text, label).toContain("Hello Asha <Admin>,");
      expect(message.html, label).toContain("Hello Asha &lt;Admin&gt;,");
    }
  });
});

describe("attendee names in organiser broadcasts", () => {
  const variables: BroadcastVariables = {
    name: "Asha Nair",
    event: "Launch night",
    eventDate: "Tue, 1 Jan 2030, 10:00 UTC",
    location: "Hall A",
    eventUrl: "https://events.test/org/launch",
    feedbackUrl: "https://events.test/org/launch/feedback",
    scheduleUrl: "https://events.test/org/launch/schedule",
    organisation: "Acme",
  };

  it("uses the neutral word in subject and body when the name does not read like one", () => {
    expect(renderBroadcastTemplate("{{name}}, doors open soon", variables)).toBe("Asha Nair, doors open soon");
    for (const name of HOSTILE_NAMES) {
      expect(renderBroadcastTemplate("{{name}}, doors open soon", { ...variables, name })).toBe("there, doors open soon");
      expect(renderBroadcastHtml("<p>Hello {{name}}</p>", { ...variables, name })).toBe("<p>Hello there</p>");
    }
  });
});

describe("attendee names at input", () => {
  const guest = (name: string) => rsvpGuestSchema.safeParse({ orgSlug: "org", eventSlug: "event", guestEmail: "person@example.test", name });

  it("refuses a new name that carries a web address, on every form that takes one", () => {
    for (const name of ["Visit www.evil.example", "WWW.evil.example", "ｗｗｗ．evil．example", "see https://evil.example", "x ftp://files.example"]) {
      const parsed = guest(name);
      expect(parsed.success, name).toBe(false);
      if (!parsed.success) expect(parsed.error.issues[0]?.message).toBe("A name can't contain a web address");
      expect(rsvpLoggedInSchema.safeParse({ orgSlug: "org", eventSlug: "event", name }).success, name).toBe(false);
      expect(manualRsvpSchema.safeParse({ organisationSlug: "org", eventId: "event_1", guestEmail: "person@example.test", name }).success, name).toBe(false);
      expect(addTeamMemberSchema.safeParse({ name, email: "person@example.test" }).success, name).toBe(false);
    }
  });

  it("refuses a web address in names checked outside the schemas (group bookings, series sign-ups)", () => {
    expect(isValidAttendeeName("Security team: reset at www.evil.example")).toBe(false);
    expect(isValidAttendeeName("Visit https://evil.example now")).toBe(false);
    expect(isValidAttendeeName("Asha Nair")).toBe(true);
  });

  it("keeps accepting real names, including ones an email would not print", () => {
    for (const name of [...REAL_NAMES.filter((value) => !value.includes("<")), "St.John Smith", "Dr.Anna Schmidt"]) expect(guest(name).success, name).toBe(true);
  });
});
