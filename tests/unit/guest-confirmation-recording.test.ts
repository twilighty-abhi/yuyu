import { beforeEach, describe, expect, it, vi } from "vitest";

/*
 * The mailbox's hourly and daily caps are counted by the callers, with
 * recordGuestConfirmation, only when the core reports that an email was
 * queued to the typed address (docs/SECURITY.md). A caller that checks the
 * limit but stops recording would turn those caps off for its path, so each
 * path is asserted here: recorded with the address when an email was queued,
 * and not recorded for a repeat that sent nothing, a refusal, or a
 * signed-in sign-up. (POST /api/rsvp: tests/unit/rsvp-route.test.ts; the
 * door: door-registration-route-limits; group bookings:
 * group-pass-action-limits.)
 */
const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  mobileAuth: { value: null as { userId: string } | null },
  submit: vi.fn(),
  joinCrew: vi.fn(),
  addMember: vi.fn(),
  record: vi.fn(),
  registrationLimited: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/db", () => ({ prisma: { rSVP: { findUnique: async () => ({ id: "rsvp_1", scanCode: `yyp_t_${"A".repeat(27)}` }) }, event: { findUnique: async () => null } } }));
vi.mock("@/lib/audit", () => ({ recordAuditEvent: vi.fn(async () => undefined) }));
vi.mock("@/lib/rsvpCore", () => ({ submitRsvpCore: mocks.submit }));
vi.mock("@/lib/rateLimit", () => ({
  REGISTRATION_MAILBOX_LIMIT_MESSAGE: "mailbox",
  getClientIpFromHeaders: () => "203.0.113.7",
  registrationRateLimit: async () => ({ ok: true }),
  recordGuestConfirmation: mocks.record,
}));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isRegistrationRateLimited: mocks.registrationLimited }));
vi.mock("@/lib/mobile/route", () => ({
  mobileRoute: (_name: string, handler: (request: Request, params: unknown, context: { auth: { userId: string } | null }) => Promise<Response>) =>
    (request: Request) => handler(request, {}, { auth: mocks.mobileAuth.value }),
}));
vi.mock("@/lib/imageValidation", () => ({ createSafeWebpDerivative: vi.fn() }));
vi.mock("@/lib/permissions", () => ({ isUserEmailVerified: async () => true }));
vi.mock("@/lib/storage", () => ({ getPublicUrl: vi.fn(), uploadFile: vi.fn() }));
vi.mock("@/lib/core/eventProgramme", () => ({ revalidateEventWebsitePaths: vi.fn() }));
vi.mock("@/lib/core/crew", () => ({ joinCrewWithLink: mocks.joinCrew, loadCrewJoinPage: async () => null }));
vi.mock("@/lib/core/teams", () => ({
  resolveTeamByManageToken: async () => ({ teamId: "team_1", eventId: "event_1" }),
  addTeamMemberByLeader: mocks.addMember,
}));

import { POST as mobileRsvp } from "@/app/api/mobile/v1/rsvp/route";
import { submitRsvp } from "@/app/actions/rsvp";
import { joinCrew } from "@/app/actions/crew";
import { addTeamMemberAction } from "@/app/actions/teams";

type Report = { emailReport?: { queuedEmail: boolean } };
/** The core's answer, with what it reports about the email. */
function coreAnswers(result: unknown, queuedEmail: boolean) {
  mocks.submit.mockImplementation(async (_input: unknown, opts: Report) => {
    if (opts.emailReport) opts.emailReport.queuedEmail = queuedEmail;
    return result;
  });
}
const accepted = { ok: true, data: { status: "CONFIRMED", ticketToken: "ticket-1", teamId: null } };
const guestBody = { orgSlug: "org", eventSlug: "event", guestEmail: " Guest+One@Example.Test ", name: "Guest" };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.auth.mockResolvedValue(null);
  mocks.mobileAuth.value = null;
  mocks.registrationLimited.mockResolvedValue(false);
});

describe("POST /api/mobile/v1/rsvp", () => {
  const post = () => mobileRsvp(new Request("https://events.example.test/api/mobile/v1/rsvp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(guestBody) }), { params: Promise.resolve({}) } as never);

  it("records the guest's mailbox when an email was queued, and the answer never carries the report", async () => {
    coreAnswers(accepted, true);
    const response = await post();
    expect(response.status).toBe(200);
    expect(JSON.stringify(await response.json())).not.toMatch(/queuedEmail|emailReport/);
    expect(mocks.record).toHaveBeenCalledExactlyOnceWith("guest+one@example.test");
  });

  it("records nothing for a repeat that sent nothing, a refusal, or a signed-in sign-up, with the same answer for the repeat", async () => {
    coreAnswers(accepted, true);
    const first = await (await post()).json();
    mocks.record.mockClear();
    coreAnswers(accepted, false);
    expect(await (await post()).json()).toEqual(first);
    coreAnswers({ ok: false, error: "Registration is closed for this event." }, false);
    await post();
    mocks.mobileAuth.value = { userId: "user_1" };
    coreAnswers(accepted, true);
    await post();
    expect(mocks.record).not.toHaveBeenCalled();
  });
});

describe("submitRsvp", () => {
  it("records the guest's mailbox only when an email was queued", async () => {
    coreAnswers(accepted, true);
    const first = await submitRsvp(guestBody);
    expect(JSON.stringify(first)).not.toMatch(/queuedEmail|emailReport/);
    expect(mocks.record).toHaveBeenCalledExactlyOnceWith(guestBody.guestEmail);
    mocks.record.mockClear();
    coreAnswers(accepted, false);
    expect(await submitRsvp(guestBody)).toEqual(first);
    coreAnswers({ ok: false, error: "Registration is closed for this event." }, false);
    await submitRsvp(guestBody);
    mocks.auth.mockResolvedValue({ user: { id: "user_1" } });
    coreAnswers(accepted, true);
    await submitRsvp({ orgSlug: "org", eventSlug: "event" });
    expect(mocks.record).not.toHaveBeenCalled();
  });
});

describe("joinCrew", () => {
  const crewAnswers = (result: unknown, queuedEmail: boolean) => mocks.joinCrew.mockImplementation(async (_token: unknown, _member: unknown, report?: { queuedEmail: boolean }) => {
    if (report) report.queuedEmail = queuedEmail;
    return result;
  });
  const input = { token: "t".repeat(43), member: { name: "Crew Person", email: "crew+a@example.test" } };
  const joined = { ok: true, data: { eventTitle: "Fair" } };

  it("records the mailbox only when a member was added and emailed", async () => {
    crewAnswers(joined, true);
    expect(await joinCrew(input)).toEqual(joined);
    expect(mocks.record).toHaveBeenCalledExactlyOnceWith("crew+a@example.test");
    mocks.record.mockClear();
    // An address already on the crew gets the same answer and no email.
    crewAnswers(joined, false);
    expect(await joinCrew(input)).toEqual(joined);
    crewAnswers({ ok: false, error: "This crew link is no longer valid. Ask the organisers for a new one." }, false);
    await joinCrew(input);
    mocks.registrationLimited.mockResolvedValue("Too many registration attempts. Please try again shortly.");
    await joinCrew(input);
    expect(mocks.record).not.toHaveBeenCalled();
  });
});

describe("addTeamMemberAction", () => {
  const ref = { manageToken: "m".repeat(43) };
  const member = { name: "New Member", email: "Member+T@Example.test" };

  it("checks the limits for the member's address and records it only when the member was added", async () => {
    mocks.addMember.mockResolvedValue({ ok: true, data: { rsvpId: "rsvp_2", status: "CONFIRMED" } });
    expect(await addTeamMemberAction(ref, member)).toEqual({ ok: true });
    expect(mocks.registrationLimited).toHaveBeenCalledWith(member.email);
    expect(mocks.record).toHaveBeenCalledExactlyOnceWith(member.email);
    mocks.record.mockClear();
    // An address already registered: the leader gets the same answer, and nothing is recorded.
    mocks.addMember.mockResolvedValue({ ok: true, data: { rsvpId: null, status: null } });
    expect(await addTeamMemberAction(ref, member)).toEqual({ ok: true });
    expect(mocks.record).not.toHaveBeenCalled();
    mocks.addMember.mockResolvedValue({ ok: false, error: "Your team is already full." });
    await addTeamMemberAction(ref, member);
    mocks.addMember.mockClear();
    mocks.registrationLimited.mockResolvedValue("Too many registration attempts for this email for now.");
    expect(await addTeamMemberAction(ref, member)).toEqual({ ok: false, error: "Too many members added. Please try again later." });
    expect(mocks.addMember).not.toHaveBeenCalled();
    expect(mocks.record).not.toHaveBeenCalled();
  });
});
