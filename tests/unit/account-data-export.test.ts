import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  audit: vi.fn(),
  rateLimit: vi.fn(),
  user: vi.fn(),
  accounts: vi.fn(),
  memberships: vi.fn(),
  rsvps: vi.fn(),
  responses: vi.fn(),
  collaborators: vi.fn(),
  passBookings: vi.fn(),
  emailPreferences: vi.fn(),
  speakerProposals: vi.fn(),
  emailSuppressions: vi.fn(),
  follows: vi.fn(),
  connectedApps: vi.fn(),
  recent: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/audit", () => ({ recordAuditEvent: mocks.audit }));
vi.mock("@/lib/rateLimit", () => ({ checkRateLimitById: mocks.rateLimit }));
vi.mock("@/lib/reauth", () => ({ hasRecentAuthentication: mocks.recent }));
vi.mock("@/lib/db", () => ({ prisma: {
  user: { findUnique: mocks.user },
  account: { findMany: mocks.accounts },
  membership: { findMany: mocks.memberships },
  rSVP: { findMany: mocks.rsvps },
  eventFeedbackResponse: { findMany: mocks.responses },
  eventCollaborator: { findMany: mocks.collaborators },
  passBooking: { findMany: mocks.passBookings },
  emailPreference: { findMany: mocks.emailPreferences },
  speakerProposal: { findMany: mocks.speakerProposals },
  emailSuppression: { findMany: mocks.emailSuppressions },
  organisationFollower: { findMany: mocks.follows },
  mcpOAuthGrant: { findMany: mocks.connectedApps },
  pushSubscription: { findMany: async () => [] },
} }));

import { GET } from "@/app/api/exports/account/route";
import { buildAccountDataExport, type AccountExportSource } from "@/lib/accountDataExport";

const SECRETS = {
  passwordHash: "$2b$12$secret-password-hash",
  mfaSecretEncrypted: "enc:mfa-seed-value",
  recoveryCodeHashes: ["recovery-hash-1"],
  sessionVersion: 7,
  checkInToken: "ticket-token-value",
  certificateToken: "certificate-token-value",
  access_token: "oauth-access-token",
  refresh_token: "oauth-refresh-token",
  id_token: "oauth-id-token",
};

/** Source rows polluted with secret columns, as if a loader over-selected. */
function pollutedSource(): AccountExportSource {
  const source = {
    user: {
      name: "Ada Lovelace",
      email: "ada@example.test",
      emailVerified: new Date("2030-01-01T00:00:00Z"),
      createdAt: new Date("2029-12-01T00:00:00Z"),
      mfaEnabledAt: new Date("2030-01-02T00:00:00Z"),
      passwordHash: SECRETS.passwordHash,
      mfaSecretEncrypted: SECRETS.mfaSecretEncrypted,
      recoveryCodeHashes: SECRETS.recoveryCodeHashes,
      sessionVersion: SECRETS.sessionVersion,
    },
    signInProviders: [{ provider: "google", access_token: SECRETS.access_token, refresh_token: SECRETS.refresh_token, id_token: SECRETS.id_token }],
    memberships: [{ role: "OWNER", createdAt: new Date("2030-01-03T00:00:00Z"), organisation: { name: "Analytical Society", slug: "analytical" } }],
    registrations: [{
      status: "CONFIRMED",
      createdAt: new Date("2030-02-01T00:00:00Z"),
      checkedInAt: new Date("2030-03-01T10:05:00Z"),
      checkInToken: SECRETS.checkInToken,
      event: { title: "Engines Meetup", startDateTime: new Date("2030-03-01T10:00:00Z"), endDateTime: new Date("2030-03-01T12:00:00Z"), timezone: "Europe/London", organisation: { name: "Analytical Society" } },
      eventInstance: null,
      answers: [{ valueText: "Analytical Engines", valueBool: null, valueNumber: null, valueDate: null, field: { label: "Company" } }],
    }],
    feedback: [{
      submittedAt: new Date("2030-03-02T00:00:00Z"),
      certificateToken: SECRETS.certificateToken,
      form: { event: { title: "Engines Meetup", organisation: { name: "Analytical Society" } } },
      answers: [{ fieldLabel: "Rating", valueText: null, valueBool: null, valueNumber: 5, valueDate: null }],
    }],
    collaborations: [{ permissions: ["CHECK_IN"], createdAt: new Date("2030-02-05T00:00:00Z"), event: { title: "Engines Meetup", organisation: { name: "Analytical Society" } }, series: null }],
  };
  return source as unknown as AccountExportSource;
}

describe("account data export shaping", () => {
  it("includes the user's own attendance confirmation reply, never its token hash", () => {
    const source = pollutedSource();
    // A loader that over-selected the token hash must still not leak it.
    (source.registrations[0] as unknown as { attendanceCheck: unknown }).attendanceCheck = {
      sentAt: new Date("2030-02-27T09:00:00Z"),
      response: "NOT_ATTENDING",
      respondedAt: new Date("2030-02-27T10:00:00Z"),
      note: "Train strike",
      tokenHash: "a".repeat(64),
    };
    const data = buildAccountDataExport(source, new Date("2030-04-01T00:00:00Z"));
    expect(data.registrations[0]!.attendanceConfirmation).toEqual({
      askedAt: "2030-02-27T09:00:00.000Z",
      response: "NOT_ATTENDING",
      respondedAt: "2030-02-27T10:00:00.000Z",
      note: "Train strike",
    });
    expect(JSON.stringify(data)).not.toContain("a".repeat(64));
    expect(buildAccountDataExport(pollutedSource()).registrations[0]!.attendanceConfirmation).toBeNull();
  });

  it("includes the user's own data", () => {
    const data = buildAccountDataExport(pollutedSource(), new Date("2030-04-01T00:00:00Z"));
    expect(data.profile).toEqual({
      name: "Ada Lovelace",
      email: "ada@example.test",
      emailVerified: true,
      emailVerifiedAt: "2030-01-01T00:00:00.000Z",
      accountCreatedAt: "2029-12-01T00:00:00.000Z",
      twoFactorAuthenticationEnabled: true,
      linkedSignInProviders: ["google"],
    });
    expect(data.memberships).toEqual([{ organisation: "Analytical Society", organisationSlug: "analytical", role: "OWNER", customRole: null, joinedAt: "2030-01-03T00:00:00.000Z" }]);
    expect(data.registrations[0]).toMatchObject({
      event: "Engines Meetup",
      organisation: "Analytical Society",
      type: "event",
      status: "CONFIRMED",
      checkedInAt: "2030-03-01T10:05:00.000Z",
      answers: [{ question: "Company", answer: "Analytical Engines" }],
    });
    expect(data.feedback[0]).toMatchObject({ certificateIssued: true, answers: [{ question: "Rating", answer: 5 }] });
    expect(data.eventCollaborations[0]).toMatchObject({ event: "Engines Meetup", type: "event", permissions: ["CHECK_IN"] });
  });

  it("caps the suppressions section and flags it as truncated", () => {
    const row = { reason: "HARD_BOUNCE", createdAt: new Date("2030-01-01T00:00:00Z"), expiresAt: null, organisation: null };
    const data = buildAccountDataExport({ ...pollutedSource(), emailSuppressions: Array.from({ length: 2001 }, () => row) });
    expect(data.emailSuppressions).toHaveLength(2000);
    expect(data.truncated.emailSuppressions).toBe(true);
    expect(buildAccountDataExport(pollutedSource()).truncated.emailSuppressions).toBe(false);
  });

  it("never copies secrets, hashes, or bearer tokens into the file", () => {
    const json = JSON.stringify(buildAccountDataExport(pollutedSource()));
    for (const value of [SECRETS.passwordHash, SECRETS.mfaSecretEncrypted, SECRETS.recoveryCodeHashes[0], SECRETS.checkInToken, SECRETS.certificateToken, SECRETS.access_token, SECRETS.refresh_token, SECRETS.id_token]) {
      expect(json).not.toContain(value);
    }
    for (const key of ["passwordHash", "mfaSecret", "recoveryCode", "sessionVersion", "checkInToken", "certificateToken", "access_token", "refresh_token", "id_token"]) {
      expect(json).not.toContain(`"${key}`);
    }
  });
});

describe("account data export: event-group bookings", () => {
  it("lists the user's bookings, people, answers and events, never pass secrets", () => {
    const source = pollutedSource();
    const passSecrets = { scanCode: "yyp_" + "s".repeat(27), viewToken: "v".repeat(43), manageTokenHash: "h".repeat(64) };
    (source as unknown as { passBookings: unknown }).passBookings = [{
      contactName: "Ada Lovelace",
      contactEmail: "ada@example.test",
      createdAt: new Date("2030-02-10T00:00:00Z"),
      guardianConsentAt: new Date("2030-02-10T00:00:00Z"),
      manageTokenHash: passSecrets.manageTokenHash,
      eventGroup: { title: "Science Weekend", organisation: { name: "Analytical Society" } },
      answers: [
        { passId: null, valueText: "+14155550123", valueBool: null, valueNumber: null, valueDate: null, field: { label: "Phone" } },
        { passId: "pass_1", valueText: "M", valueBool: null, valueNumber: null, valueDate: null, field: { label: "T-shirt size" } },
      ],
      passes: [{
        id: "pass_1",
        name: "Young Ada",
        isMinor: true,
        guardianName: "Ada Lovelace",
        guardianPhone: "+14155550123",
        scanCode: passSecrets.scanCode,
        viewToken: passSecrets.viewToken,
        rsvps: [{ status: "CONFIRMED", checkedInAt: null, checkInToken: SECRETS.checkInToken, event: { title: "Day one", startDateTime: new Date("2030-03-01T09:00:00Z") } }],
      }],
    }];
    const data = buildAccountDataExport(source, new Date("2030-04-01T00:00:00Z"));
    expect(data.eventGroupBookings).toEqual([{
      group: "Science Weekend",
      organisation: "Analytical Society",
      contactName: "Ada Lovelace",
      contactEmail: "ada@example.test",
      bookedAt: "2030-02-10T00:00:00.000Z",
      guardianConsentAt: "2030-02-10T00:00:00.000Z",
      personalDetailsRemovedAt: null,
      answers: [{ question: "Phone", answer: "+14155550123" }],
      people: [{
        name: "Young Ada",
        isMinor: true,
        guardianName: "Ada Lovelace",
        guardianPhone: "+14155550123",
        answers: [{ question: "T-shirt size", answer: "M" }],
        events: [{ event: "Day one", startsAt: "2030-03-01T09:00:00.000Z", status: "CONFIRMED", checkedInAt: null }],
      }],
      contactIsYou: true,
    }]);
    const json = JSON.stringify(data);
    for (const value of Object.values(passSecrets)) expect(json).not.toContain(value);
    for (const key of ["scanCode", "viewToken", "manageTokenHash"]) expect(json).not.toContain(`"${key}`);
  });

  it("says when the organiser removed personal details, without claiming a person was not a minor", () => {
    const source = pollutedSource();
    (source as unknown as { passBookings: unknown }).passBookings = [{
      contactName: "Ada Lovelace",
      contactEmail: "ada@example.test",
      createdAt: new Date("2030-02-10T00:00:00Z"),
      guardianConsentAt: null,
      dataRemovedAt: new Date("2030-03-10T00:00:00Z"),
      eventGroup: { title: "Science Weekend", organisation: { name: "Analytical Society" } },
      answers: [],
      passes: [{
        id: "pass_1",
        name: "Young Ada",
        isMinor: false,
        guardianName: null,
        guardianPhone: null,
        rsvps: [{ status: "CONFIRMED", checkedInAt: new Date("2030-03-01T09:30:00Z"), event: { title: "Day one", startDateTime: new Date("2030-03-01T09:00:00Z") } }],
      }],
    }];
    const [booking] = buildAccountDataExport(source, new Date("2030-04-01T00:00:00Z")).eventGroupBookings;
    expect(booking).toMatchObject({ guardianConsentAt: null, personalDetailsRemovedAt: "2030-03-10T00:00:00.000Z", answers: [] });
    expect(booking!.people).toEqual([{
      name: "Young Ada",
      isMinor: null,
      guardianName: null,
      guardianPhone: null,
      answers: [],
      events: [{ event: "Day one", startsAt: "2030-03-01T09:00:00.000Z", status: "CONFIRMED", checkedInAt: "2030-03-01T09:30:00.000Z" }],
    }]);
  });

  it("leaves out later per-event state of a booking made for someone else's email", () => {
    const source = pollutedSource();
    (source as unknown as { passBookings: unknown }).passBookings = [{
      contactName: "Grace Hopper",
      contactEmail: "grace@example.test",
      createdAt: new Date("2030-02-10T00:00:00Z"),
      guardianConsentAt: null,
      eventGroup: { title: "Science Weekend", organisation: { name: "Analytical Society" } },
      answers: [],
      passes: [{
        id: "pass_1",
        name: "Grace Hopper",
        isMinor: false,
        guardianName: null,
        guardianPhone: null,
        rsvps: [{ status: "CANCELLED", checkedInAt: new Date("2030-03-01T09:30:00Z"), event: { title: "Added later", startDateTime: new Date("2030-03-01T09:00:00Z") } }],
      }],
    }];
    const [booking] = buildAccountDataExport(source, new Date("2030-04-01T00:00:00Z")).eventGroupBookings;
    expect(booking).toMatchObject({ contactEmail: "grace@example.test", contactIsYou: false, people: [{ name: "Grace Hopper", events: [] }] });
    expect(JSON.stringify(booking)).not.toContain("Added later");
  });

  it("is an empty list for older sources without bookings", () => {
    expect(buildAccountDataExport(pollutedSource()).eventGroupBookings).toEqual([]);
  });
});

describe("account data export route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.auth.mockResolvedValue({ user: { id: "user_1" } });
    mocks.recent.mockResolvedValue(true);
    mocks.rateLimit.mockResolvedValue(true);
    mocks.user.mockResolvedValue({ name: "Ada", email: "ada@example.test", emailVerified: null, createdAt: new Date("2030-01-01T00:00:00Z"), mfaEnabledAt: null });
    mocks.accounts.mockResolvedValue([]);
    mocks.memberships.mockResolvedValue([]);
    mocks.rsvps.mockResolvedValue([]);
    mocks.responses.mockResolvedValue([]);
    mocks.collaborators.mockResolvedValue([]);
    mocks.passBookings.mockResolvedValue([]);
    mocks.emailPreferences.mockResolvedValue([]);
    mocks.follows.mockResolvedValue([]);
    mocks.connectedApps.mockResolvedValue([]);
    mocks.speakerProposals.mockResolvedValue([]);
    mocks.emailSuppressions.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("requires a signed-in user and reads nothing otherwise", async () => {
    mocks.auth.mockResolvedValue(null);
    const response = await GET();
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toContain("no-store");
    for (const query of [mocks.user, mocks.memberships, mocks.rsvps, mocks.responses, mocks.collaborators, mocks.passBookings]) expect(query).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("needs a sign-in within the last 10 minutes and reads nothing otherwise", async () => {
    mocks.recent.mockResolvedValue(false);
    const response = await GET();
    expect(response.status).toBe(403);
    expect(response.headers.get("x-yuyu-reauth-required")).toBe("1");
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(await response.text()).toBe("");
    for (const query of [mocks.user, mocks.memberships, mocks.rsvps, mocks.responses, mocks.collaborators, mocks.passBookings]) expect(query).not.toHaveBeenCalled();
    expect(mocks.rateLimit).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("is rate limited per user before any data is read", async () => {
    mocks.rateLimit.mockResolvedValue(false);
    const response = await GET();
    expect(response.status).toBe(429);
    expect(mocks.rateLimit).toHaveBeenCalledWith("dataExport", "user:user_1");
    expect(mocks.rsvps).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("also exports bookings made signed out whose contact email is the user's verified email", async () => {
    mocks.user.mockResolvedValue({ name: "Ada", email: "Ada@Example.test", emailVerified: new Date("2030-01-01T00:00:00Z"), createdAt: new Date("2030-01-01T00:00:00Z"), mfaEnabledAt: null });
    expect((await GET()).status).toBe(200);
    expect(mocks.passBookings.mock.calls[0][0].where).toEqual({ OR: [{ userId: "user_1" }, { userId: null, contactEmail: "ada@example.test" }] });
    // Follows made with the verified address before signing in are the person's too (docs/FOLLOWERS.md).
    expect(mocks.follows.mock.calls[0][0].where).toEqual({ OR: [{ userId: "user_1" }, { email: "ada@example.test" }] });
    // Call-for-speakers proposals sent signed out to the verified address are the person's too.
    expect(mocks.speakerProposals.mock.calls[0][0].where).toEqual({ OR: [{ userId: "user_1" }, { userId: null, submitterEmail: "ada@example.test" }] });
  });

  it("exports the verified address's suppressions, found through its email key, when email keys can be made", async () => {
    vi.stubEnv("MFA_ENCRYPTION_KEY", Buffer.alloc(32, 7).toString("base64"));
    mocks.user.mockResolvedValue({ name: "Ada", email: "Ada@Example.test", emailVerified: new Date("2030-01-01T00:00:00Z"), createdAt: new Date("2030-01-01T00:00:00Z"), mfaEnabledAt: null });
    mocks.emailSuppressions.mockResolvedValue([
      { reason: "COMPLAINT", createdAt: new Date("2030-02-01T00:00:00Z"), expiresAt: null, organisation: { name: "Example Makers" } },
      { reason: "SOFT_BOUNCE", createdAt: new Date("2030-01-15T00:00:00Z"), expiresAt: new Date("2030-02-15T00:00:00Z"), organisation: null },
    ]);
    const response = await GET();
    expect(response.status).toBe(200);
    const query = mocks.emailSuppressions.mock.calls[0][0];
    expect(Object.keys(query.where)).toEqual(["emailKey"]);
    expect(query.where.emailKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(JSON.stringify(query.select)).not.toContain("emailKey");
    const body = JSON.parse(await response.text());
    expect(body.emailSuppressions).toEqual([
      { reason: "COMPLAINT", organisation: "Example Makers", since: "2030-02-01T00:00:00.000Z", until: null },
      { reason: "SOFT_BOUNCE", organisation: null, since: "2030-01-15T00:00:00.000Z", until: "2030-02-15T00:00:00.000Z" },
    ]);
    expect(body.truncated.emailSuppressions).toBe(false);
    expect(JSON.stringify(body)).not.toContain(query.where.emailKey);
  });

  it("reads no suppressions for an unverified address", async () => {
    vi.stubEnv("MFA_ENCRYPTION_KEY", Buffer.alloc(32, 7).toString("base64"));
    const response = await GET();
    expect(response.status).toBe(200);
    expect(mocks.emailSuppressions).not.toHaveBeenCalled();
    expect(JSON.parse(await response.text()).emailSuppressions).toEqual([]);
  });

  it("queries only the session user's rows and returns an audited, private attachment", async () => {
    const response = await GET();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(response.headers.get("content-disposition")).toMatch(/^attachment; filename="yuyu-account-data-\d{4}-\d{2}-\d{2}\.json"$/);
    expect(response.headers.get("cache-control")).toBe("private, no-store");

    expect(mocks.user.mock.calls[0][0].where).toEqual({ id: "user_1" });
    expect(mocks.accounts.mock.calls[0][0].where).toEqual({ userId: "user_1" });
    expect(mocks.memberships.mock.calls[0][0].where).toEqual({ userId: "user_1" });
    expect(mocks.rsvps.mock.calls[0][0].where).toEqual({ userId: "user_1" });
    expect(mocks.responses.mock.calls[0][0].where).toEqual({ rsvp: { is: { userId: "user_1" } } });
    expect(mocks.collaborators.mock.calls[0][0].where).toEqual({ userId: "user_1" });
    expect(mocks.passBookings.mock.calls[0][0].where).toEqual({ userId: "user_1" });
    // An unverified address may be someone else's: only follows tied to the account, never the token digest.
    expect(mocks.follows.mock.calls[0][0].where).toEqual({ userId: "user_1" });
    for (const key of ["confirmTokenHash", "emailKey"]) expect(JSON.stringify(mocks.follows.mock.calls[0][0].select)).not.toContain(key);
    // Connected AI assistants (docs/MCP.md): the person's own grants, never a token digest.
    expect(mocks.connectedApps.mock.calls[0][0].where).toEqual({ userId: "user_1" });
    for (const key of ["accessTokenHash", "refreshTokenHash", "previousRefreshTokenHash", "clientSecretHash"]) expect(JSON.stringify(mocks.connectedApps.mock.calls[0][0].select)).not.toContain(key);
    // Pass secrets are never selected.
    const bookingSelect = JSON.stringify(mocks.passBookings.mock.calls[0][0].select);
    for (const key of ["manageTokenHash", "scanCode", "viewToken"]) expect(bookingSelect).not.toContain(key);
    // An unverified address may be someone else's: proposals by account only, never the link digest or reviews.
    expect(mocks.speakerProposals.mock.calls[0][0].where).toEqual({ userId: "user_1" });
    const proposalSelect = JSON.stringify(mocks.speakerProposals.mock.calls[0][0].select);
    for (const key of ["manageTokenHash", "responseTokenHash", "reviews", '"decision":']) expect(proposalSelect).not.toContain(key);
    // The decision times are the speaker's own; the unsent decision is not.
    expect(proposalSelect).toContain('"decisionSentAt":true');
    expect(proposalSelect).toContain('"respondedAt":true');

    // Explicit selects never request secret columns.
    expect(mocks.user.mock.calls[0][0].select).not.toHaveProperty("passwordHash");
    expect(mocks.user.mock.calls[0][0].select).not.toHaveProperty("mfaSecretEncrypted");
    expect(mocks.user.mock.calls[0][0].select).not.toHaveProperty("recoveryCodeHashes");
    expect(mocks.accounts.mock.calls[0][0].select).toEqual({ provider: true });
    expect(mocks.rsvps.mock.calls[0][0].select).not.toHaveProperty("checkInToken");
    expect(mocks.rsvps.mock.calls[0][0].select.attendanceCheck).toEqual({ select: { sentAt: true, response: true, respondedAt: true, note: true } });

    expect(mocks.audit).toHaveBeenCalledWith({ action: "ACCOUNT_DATA_EXPORTED", actorUserId: "user_1", targetType: "User", targetId: "user_1" });
    const body = JSON.parse(await response.text());
    expect(body.profile.email).toBe("ada@example.test");
  });
});
