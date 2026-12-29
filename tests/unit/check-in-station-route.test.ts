import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  eventFind: vi.fn(),
  rsvpFindFirst: vi.fn(),
  rsvpFindUnique: vi.fn(),
  rsvpFindMany: vi.fn(),
  updateMany: vi.fn(),
  checkInEventCreate: vi.fn(),
  checkInEventFindFirst: vi.fn(),
  checkInEventFindMany: vi.fn(),
  transaction: vi.fn(),
  rateLimit: vi.fn(),
  createProof: vi.fn(),
  verifyPin: vi.fn(),
  recordHit: vi.fn(),
  releaseHit: vi.fn(),
  audit: vi.fn(),
  opsAlert: vi.fn(),
  earlierUnlock: vi.fn(),
  auth: vi.fn(),
  canAccessEvent: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ prisma: {
  event: { findFirst: mocks.eventFind },
  rSVP: { findFirst: mocks.rsvpFindFirst, findUnique: mocks.rsvpFindUnique, findMany: mocks.rsvpFindMany },
  checkInEvent: { create: mocks.checkInEventCreate, findMany: mocks.checkInEventFindMany },
  $transaction: mocks.transaction,
} }));
vi.mock("@/lib/rateLimit", () => ({
  getClientIpFromHeaders: () => "203.0.113.9",
  checkRateLimitById: mocks.rateLimit,
  recordRateLimitHit: mocks.recordHit,
  releaseRateLimitHit: mocks.releaseHit,
}));
vi.mock("@/lib/audit", () => ({ recordAuditEvent: mocks.audit }));
vi.mock("@/lib/opsAlerts", () => ({ reportOpsAlert: mocks.opsAlert }));
vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/eventAccess", () => ({ canAccessEvent: mocks.canAccessEvent }));
vi.mock("@/lib/stationProofSignature", () => ({ readSignedStationProof: (value: string | undefined) => (value ? { payload: "p", proof: { eventId: "event_1", version: 1, expiresAt: 1, device: "device_1" } } : null), stationRateLimitKey: () => "station:event_1:device_1" }));
vi.mock("@/lib/checkInStation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/checkInStation")>();
  return {
    // The real auto-off rule (isStationExpired) and undo window; proofs and PINs are stubbed.
    isStationExpired: actual.isStationExpired,
    STATION_UNDO_WINDOW_MS: actual.STATION_UNDO_WINDOW_MS,
    STATION_UNDO_REFUSED: actual.STATION_UNDO_REFUSED,
    stationUndoSince: actual.stationUndoSince,
    CHECK_IN_STATION_COOKIE: "station-proof",
    createCheckInStationProof: mocks.createProof,
    hasValidCheckInStationProof: () => true,
    earlierStationUnlockKey: mocks.earlierUnlock,
    stationProofCookieExpiresAt: (now: number) => new Date(now + 31 * 24 * 60 * 60 * 1000),
    verifyStationPin: mocks.verifyPin,
  };
});
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => ({ value: "proof" }) }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
// "Check in all" (lib/core/checkin.ts) is covered by tests/integration/booking-checkin-anywhere.db.test.ts.
vi.mock("@/lib/core/checkin", () => ({ checkInBookingInContext: vi.fn(), loadBookingCompanions: async () => [] }));

import { POST } from "@/app/api/check-in/station/route";

const event = {
  id: "event_1",
  title: "Production event",
  slug: "event",
  organisationId: "org_1",
  startDateTime: new Date("2035-01-01T10:00:00.000Z"),
  endDateTime: new Date("2035-01-01T12:00:00.000Z"),
  status: "PUBLISHED",
  stationCanOverrideCapacity: false,
  checkInStationPinHash: "hash",
  checkInStationSecretVersion: 2,
  organisation: { slug: "org", name: "Org", logoUrl: null },
};

const rsvp = {
  id: "rsvp_1",
  eventId: "event_1",
  status: "CONFIRMED",
  checkedInAt: null,
  checkInToken: "opaque-token-123",
  scanCode: "yyp_t_AAAAAAAAAAAAAAAAAAAAAAAAAAA",
  guestName: "Guest",
  guestEmail: "guest@example.test",
  user: null,
  answers: [],
};

function request(action: string, extra: Record<string, unknown> = {}) {
  return new Request("https://events.example.test/api/check-in/station", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ organisationSlug: "org", eventSlug: "event", action, ...extra }),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.eventFind.mockResolvedValue(event);
  mocks.rsvpFindFirst.mockResolvedValue(rsvp);
  mocks.rateLimit.mockResolvedValue(true);
  mocks.createProof.mockReturnValue("proof");
  mocks.verifyPin.mockResolvedValue(true);
  mocks.recordHit.mockResolvedValue({ count: 1, max: 50 });
  mocks.releaseHit.mockResolvedValue(undefined);
  mocks.audit.mockResolvedValue({});
  mocks.earlierUnlock.mockReturnValue(null);
  mocks.checkInEventFindMany.mockResolvedValue([]);
  mocks.auth.mockResolvedValue(null);
  mocks.canAccessEvent.mockResolvedValue(false);
  mocks.transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) => callback({
    // The commit re-reads the event's check-in mode under FOR SHARE: a whole-event event here.
    $queryRaw: async () => [{ dailyCheckIn: false, startDateTime: new Date(0), endDateTime: new Date(1), timezone: "UTC", checkInDayStartMinute: 240 }],
    rSVP: { updateMany: mocks.updateMany, findUnique: mocks.rsvpFindUnique },
    checkInEvent: { create: mocks.checkInEventCreate, findFirst: mocks.checkInEventFindFirst },
  }));
});

describe("venue check-in station route", () => {
  it("opens with the PIN at any time before the event and up to 7 days after it ends", async () => {
    // The fixture event starts in 2035.
    const early = await POST(request("unlock", { pin: "12345678" }));
    expect(early.status).toBe(200);
    expect(early.headers.get("set-cookie")).toContain("station-proof=proof");
    const day = 86_400_000;
    mocks.eventFind.mockResolvedValue({ ...event, startDateTime: new Date(Date.now() - 7 * day), endDateTime: new Date(Date.now() - 6 * day) });
    const late = await POST(request("unlock", { pin: "12345678" }));
    expect(late.status).toBe(200);
    expect(mocks.createProof).toHaveBeenLastCalledWith("event_1", 2, expect.any(Number));
  });

  it("turns itself off 7 days after the event ended: unlock and an open device answer like a disabled station", async () => {
    const day = 86_400_000;
    mocks.eventFind.mockResolvedValue({ ...event, startDateTime: new Date(Date.now() - 9 * day), endDateTime: new Date(Date.now() - 8 * day) });
    const disabled = await (async () => {
      mocks.eventFind.mockResolvedValueOnce({ ...event, checkInStationPinHash: null });
      const response = await POST(request("unlock", { pin: "12345678" }));
      return { status: response.status, body: await response.json() };
    })();
    const unlock = await POST(request("unlock", { pin: "12345678" }));
    expect({ status: unlock.status, body: await unlock.json() }).toEqual(disabled);
    // Like a wrong PIN: one comparison against no hash, never the real one.
    expect(mocks.verifyPin).not.toHaveBeenCalledWith(expect.anything(), "hash");
    expect(mocks.createProof).not.toHaveBeenCalled();
    // A device unlocked before the cutoff (its proof is still valid) is refused
    // too, exactly like one at a turned-off station.
    mocks.eventFind.mockResolvedValueOnce({ ...event, checkInStationPinHash: null });
    const disabledBootstrap = await POST(request("bootstrap"));
    const bootstrap = await POST(request("bootstrap"));
    expect({ status: bootstrap.status, body: await bootstrap.json() }).toEqual({ status: disabledBootstrap.status, body: await disabledBootstrap.json() });
    expect(bootstrap.status).toBe(401);
    expect(mocks.rsvpFindFirst).not.toHaveBeenCalled();
  });

  it("rejects action-specific payloads before querying attendee data", async () => {
    const response = await POST(request("lookup"));
    expect(response.status).toBe(400);
    expect(mocks.eventFind).not.toHaveBeenCalled();
  });

  it("does not record a false undo when the attendee is already unchecked", async () => {
    mocks.updateMany.mockResolvedValue({ count: 0 });
    const response = await POST(request("undo", { rsvpId: rsvp.id }));
    expect(response.status).toBe(409);
    expect(mocks.checkInEventCreate).not.toHaveBeenCalled();
  });

  it("cannot check in an attendee whose status changes after preview", async () => {
    mocks.updateMany.mockResolvedValue({ count: 0 });
    mocks.rsvpFindUnique.mockResolvedValue({ status: "REJECTED", checkedInAt: null });
    const response = await POST(request("checkInRsvp", { rsvpId: rsvp.id }));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ ok: false, error: "This registration was rejected." });
    expect(mocks.checkInEventCreate).not.toHaveBeenCalled();
  });

  it("shows the attendance confirmation reply in previews and lookups, never the note", async () => {
    mocks.rsvpFindFirst.mockResolvedValue({ ...rsvp, attendanceCheck: { response: "NOT_ATTENDING" } });
    const preview = await POST(request("previewRsvp", { rsvpId: rsvp.id }));
    expect(await preview.json()).toMatchObject({ ok: true, data: { attendance: "notComing" } });
    expect(mocks.rsvpFindFirst.mock.calls[0]![0].include.attendanceCheck).toEqual({ select: { response: true } });

    mocks.rsvpFindMany.mockResolvedValue([{ ...rsvp, team: null, attendanceCheck: null }, { ...rsvp, id: "rsvp_2", team: null, attendanceCheck: { response: null } }]);
    const lookup = await POST(request("lookup", { query: "guest" }));
    const body = await lookup.json();
    expect(body.data.rows.map((row: { attendance: unknown }) => row.attendance)).toEqual([null, "noReply"]);
  });

  it("makes eligibility part of the atomic check-in write", async () => {
    mocks.updateMany.mockResolvedValue({ count: 1 });
    mocks.checkInEventCreate.mockResolvedValue({ id: "history_1" });
    const response = await POST(request("checkInRsvp", { rsvpId: rsvp.id }));
    expect(response.status).toBe(200);
    expect(mocks.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        id: rsvp.id,
        checkedInAt: null,
        status: { in: ["CONFIRMED"] },
      }),
    }));
    expect(mocks.checkInEventCreate).toHaveBeenCalledTimes(1);
  });

  it("pages Recent check-ins for this station's event only, newest first", async () => {
    const at = new Date("2035-01-01T11:00:00.000Z");
    mocks.rsvpFindMany.mockResolvedValue([{ id: "rsvp_2", checkedInAt: at, guestName: "Grace", guestEmail: "grace@example.test", user: null }]);
    const response = await POST(request("recent", { cursor: `${at.getTime() + 1000}.rsvp_9` }));
    expect(response.status).toBe(200);
    // Emails are masked at the station (lib/stationPrivacy.ts).
    expect(await response.json()).toEqual({ ok: true, data: { rows: [{ rsvpId: "rsvp_2", displayName: "Grace", email: "g•••@example.test", checkedInAt: at.toISOString(), stationMayUndo: false }], nextCursor: null } });
    expect(mocks.rsvpFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ eventId: "event_1", checkedInAt: { not: null } }),
      orderBy: [{ checkedInAt: "desc" }, { id: "desc" }],
      take: 26,
    }));
    // Names, emails and times only: never the ticket token.
    expect(mocks.rsvpFindMany.mock.calls[0]![0].select).not.toHaveProperty("checkInToken");
  });

  it("answers a malformed Recent check-ins cursor with an empty page", async () => {
    const response = await POST(request("recent", { cursor: "not-a-cursor" }));
    expect(await response.json()).toEqual({ ok: true, data: { rows: [], nextCursor: null } });
    expect(mocks.rsvpFindMany).not.toHaveBeenCalled();
  });

  it("never returns a ticket token for a guest it did not scan, and masks their email", async () => {
    const preview = await POST(request("previewRsvp", { rsvpId: rsvp.id }));
    const body = await preview.json();
    expect(body).toMatchObject({ ok: true, data: { rsvpId: rsvp.id, checkInQrToken: null, email: "g•••@example.test" } });
    expect(JSON.stringify(body)).not.toContain(rsvp.checkInToken);

    mocks.updateMany.mockResolvedValue({ count: 1 });
    mocks.checkInEventCreate.mockResolvedValue({ id: "history_1" });
    const checkIn = await POST(request("checkInRsvp", { rsvpId: rsvp.id }));
    const checkInBody = await checkIn.json();
    expect(checkInBody).toMatchObject({ ok: true, data: { checkInQrToken: null, email: "g•••@example.test" } });
    expect(JSON.stringify(checkInBody)).not.toContain(rsvp.checkInToken);
  });

  it("returns the check-in code and full email only when the request scanned that same ticket", async () => {
    const preview = await POST(request("previewToken", { rawInput: rsvp.scanCode }));
    expect(await preview.json()).toMatchObject({ ok: true, data: { rsvpId: rsvp.id, checkInQrToken: rsvp.scanCode, email: "guest@example.test" } });
    expect(mocks.rsvpFindFirst.mock.calls.at(-1)![0].where).toEqual({ eventId: "event_1", scanCode: rsvp.scanCode });
  });

  it("still accepts the ticket token of an older QR, and answers with the check-in code, never the token", async () => {
    const preview = await POST(request("previewToken", { rawInput: rsvp.checkInToken }));
    const body = await preview.json();
    expect(body).toMatchObject({ ok: true, data: { rsvpId: rsvp.id, checkInQrToken: rsvp.scanCode, email: "guest@example.test" } });
    expect(mocks.rsvpFindFirst.mock.calls.at(-1)![0].where).toEqual({ eventId: "event_1", checkInToken: rsvp.checkInToken });
    expect(JSON.stringify(body)).not.toContain(rsvp.checkInToken);
  });

  it("gives a pass holder's pass scan code, never their ticket token, even when found by search", async () => {
    mocks.rsvpFindFirst.mockResolvedValue({ ...rsvp, passId: "pass_1", pass: { scanCode: "yyp_scan_code_only_checks_in_0001" } });
    const preview = await POST(request("previewRsvp", { rsvpId: rsvp.id }));
    const body = await preview.json();
    expect(body).toMatchObject({ ok: true, data: { checkInQrToken: "yyp_scan_code_only_checks_in_0001", email: "g•••@example.test" } });
    expect(JSON.stringify(body)).not.toContain(rsvp.checkInToken);
  });

  it("masks emails in search results, including a name that is only an email", async () => {
    mocks.rsvpFindMany.mockResolvedValue([
      { ...rsvp, team: null, attendanceCheck: null },
      { ...rsvp, id: "rsvp_2", guestName: null, guestEmail: null, user: { name: null, email: "ada@example.test" }, team: null, attendanceCheck: null },
    ]);
    const lookup = await POST(request("lookup", { query: "example" }));
    const body = await lookup.json();
    expect(body.data.rows.map((row: { displayName: string; email: string | null }) => [row.displayName, row.email])).toEqual([
      ["Guest", "g•••@example.test"],
      ["a•••@example.test", "a•••@example.test"],
    ]);
    expect(JSON.stringify(body)).not.toContain("guest@example.test");
    expect(JSON.stringify(body)).not.toContain(rsvp.checkInToken);
  });

  it("refuses to unlock once the event's failed-PIN cap is reached, before checking the PIN", async () => {
    mocks.recordHit.mockImplementation(async (bucket: string) => (bucket === "checkinStationPinFailures" ? { count: 51, max: 50 } : { count: 1, max: 5 }));
    const response = await POST(request("unlock", { pin: "12345678" }));
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("60");
    expect((await response.json()).error).toMatch(/locked/i);
    expect(mocks.verifyPin).not.toHaveBeenCalled();
    // Keyed by the PIN version, so a new PIN reopens the station.
    expect(mocks.recordHit).toHaveBeenCalledWith("checkinStationPinFailures", "event:event_1:v2");
  });

  it("one address can't use up the event's ceiling", async () => {
    mocks.recordHit.mockImplementation(async (bucket: string) => (bucket === "checkinStationPinIpFailures" ? { count: 6, max: 5 } : { count: 10, max: 50 }));
    const response = await POST(request("unlock", { pin: "12345678" }));
    expect(response.status).toBe(429);
    expect(mocks.verifyPin).not.toHaveBeenCalled();
    // The event-wide reservation is given back: this address's guess never ran.
    expect(mocks.releaseHit).toHaveBeenCalledWith("checkinStationPinFailures", "event:event_1:v2");
  });

  it("reserves each attempt before the PIN, gives it back when right, and reports the lock once when the cap is reached", async () => {
    const ok = await POST(request("unlock", { pin: "12345678" }));
    expect(ok.status).toBe(200);
    expect(mocks.releaseHit).toHaveBeenCalledWith("checkinStationPinFailures", "event:event_1:v2");
    expect(mocks.releaseHit).toHaveBeenCalledWith("checkinStationPinIpFailures", "ip:203.0.113.9:event:event_1:v2");
    expect(mocks.audit).toHaveBeenCalledWith({ action: "CHECK_IN_STATION_UNLOCKED", organisationId: "org_1", targetType: "Event", targetId: "event_1" });

    mocks.audit.mockClear();
    mocks.releaseHit.mockClear();
    mocks.verifyPin.mockResolvedValue(false);
    const wrong = await POST(request("unlock", { pin: "00000000" }));
    expect(wrong.status).toBe(401);
    expect(mocks.releaseHit).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();

    mocks.recordHit.mockResolvedValue({ count: 50, max: 50 });
    await POST(request("unlock", { pin: "00000000" }));
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: "CHECK_IN_STATION_PIN_LOCKED", organisationId: "org_1", targetId: "event_1", metadata: { version: 2 } }));
    expect(mocks.opsAlert).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(mocks.opsAlert.mock.calls[0])).not.toContain("00000000");
  });

  it("answers an unpublished event like an unknown station", async () => {
    mocks.verifyPin.mockResolvedValue(false);
    mocks.eventFind.mockResolvedValueOnce(null);
    const missing = await POST(request("unlock", { pin: "12345678" }));
    const expected = { status: missing.status, body: await missing.json() };
    expect(expected).toEqual({ status: 401, body: { ok: false, error: "Unable to open this check-in station." } });
    for (const status of ["DRAFT", "HIDDEN", "CANCELLED"]) {
      mocks.verifyPin.mockResolvedValue(true);
      mocks.eventFind.mockResolvedValueOnce({ ...event, status });
      const response = await POST(request("unlock", { pin: "12345678" }));
      expect({ status: response.status, body: await response.json() }).toEqual(expected);
    }
    expect(mocks.createProof).not.toHaveBeenCalled();
  });

  it("refuses the waitlist override unless the station may override capacity", async () => {
    mocks.rsvpFindFirst.mockResolvedValue({ ...rsvp, status: "WAITLISTED" });
    const refused = await POST(request("checkInRsvp", { rsvpId: rsvp.id, force: true }));
    expect(await refused.json()).toMatchObject({ ok: false, needsForce: false });
    expect(mocks.updateMany).not.toHaveBeenCalled();

    mocks.eventFind.mockResolvedValue({ ...event, stationCanOverrideCapacity: true });
    mocks.updateMany.mockResolvedValue({ count: 1 });
    mocks.checkInEventCreate.mockResolvedValue({ id: "history_1" });
    const allowed = await POST(request("checkInRsvp", { rsvpId: rsvp.id, force: true }));
    expect(allowed.status).toBe(200);
    expect(mocks.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ status: { in: ["CONFIRMED", "WAITLISTED", "PENDING_APPROVAL"] } }) }));
  });

  it("matches a whole email only, and shows other answers only for a scanned guest", async () => {
    mocks.rsvpFindMany.mockResolvedValue([]);
    await POST(request("lookup", { query: "ample.te" }));
    expect(JSON.stringify(mocks.rsvpFindMany.mock.calls[0]![0].where)).not.toContain("guestEmail");
    await POST(request("lookup", { query: "Guest@Example.test" }));
    expect(mocks.rsvpFindMany.mock.calls[1]![0].where.OR).toContainEqual({ guestEmail: { equals: "guest@example.test", mode: "insensitive" } });

    const answers = [{ valueText: "+91 90000 12345", field: { key: "phone", label: "Phone" } }];
    mocks.rsvpFindFirst.mockResolvedValue({ ...rsvp, answers });
    const searched = await (await POST(request("previewRsvp", { rsvpId: rsvp.id }))).json();
    expect(searched.data.registrationDetails).toEqual([]);
  });
  it("lets a device that unlocked this station before, or signed-in check-in staff, past the event's wrong-PIN lock", async () => {
    mocks.recordHit.mockImplementation(async (bucket: string) => (bucket === "checkinStationPinFailures" ? { count: 51, max: 50 } : { count: 1, max: 5 }));
    mocks.earlierUnlock.mockReturnValue("station:event_1:device_1");
    const device = await POST(request("unlock", { pin: "12345678" }));
    expect(device.status).toBe(200);
    expect(mocks.earlierUnlock).toHaveBeenCalledWith("proof", "event_1", 2);
    // Its own allowance, keyed by the device and the PIN version; never the event's or the address's.
    expect(mocks.recordHit).toHaveBeenCalledWith("checkinStationPinIpFailures", "device:station:event_1:device_1:event:event_1:v2");
    expect(mocks.recordHit).not.toHaveBeenCalledWith("checkinStationPinFailures", expect.anything());
    // The per-address unlock limit still comes first, for every requester.
    expect(mocks.rateLimit.mock.calls[0]).toEqual(["checkinStationUnlockIp", "ip:203.0.113.9"]);

    mocks.recordHit.mockClear();
    mocks.earlierUnlock.mockReturnValue(null);
    mocks.auth.mockResolvedValue({ user: { id: "user_1" } });
    mocks.canAccessEvent.mockResolvedValue(true);
    const staff = await POST(request("unlock", { pin: "12345678" }));
    expect(staff.status).toBe(200);
    expect(mocks.canAccessEvent).toHaveBeenCalledWith({ userId: "user_1", organisationId: "org_1", eventId: "event_1", permission: "CHECK_IN" });
    expect(mocks.recordHit).toHaveBeenCalledWith("checkinStationPinIpFailures", "user:user_1:event:event_1:v2");
    expect(mocks.recordHit).not.toHaveBeenCalledWith("checkinStationPinFailures", expect.anything());

    // A signed-in account without check-in access is a stranger: the lock applies.
    mocks.canAccessEvent.mockResolvedValue(false);
    const member = await POST(request("unlock", { pin: "12345678" }));
    expect(member.status).toBe(429);
    expect(mocks.verifyPin).toHaveBeenCalledTimes(2);
  });

  it("still limits wrong PINs from a known device, and never reports the event lock for them", async () => {
    mocks.earlierUnlock.mockReturnValue("station:event_1:device_1");
    mocks.verifyPin.mockResolvedValue(false);
    mocks.recordHit.mockResolvedValue({ count: 5, max: 5 });
    expect((await POST(request("unlock", { pin: "00000000" }))).status).toBe(401);
    expect(mocks.opsAlert).not.toHaveBeenCalled();
    mocks.recordHit.mockResolvedValue({ count: 6, max: 5 });
    const over = await POST(request("unlock", { pin: "00000000" }));
    expect(over.status).toBe(429);
    expect(mocks.verifyPin).toHaveBeenCalledTimes(1);
    expect(mocks.releaseHit).toHaveBeenCalledWith("checkinStationPinIpFailures", "device:station:event_1:device_1:event:event_1:v2");
  });

  it("keeps the station cookie after the proof expires, so the device is recognised next time", async () => {
    const response = await POST(request("unlock", { pin: "12345678" }));
    const expires = Date.parse(/expires=([^;]+)/i.exec(response.headers.get("set-cookie") ?? "")![1]!);
    expect(expires).toBeGreaterThan(Date.now() + 30 * 24 * 60 * 60 * 1000);
  });

  it("undoes only a check-in the station made in the last 10 minutes", async () => {
    mocks.rsvpFindUnique.mockResolvedValue({ checkedInAt: new Date() });
    mocks.checkInEventFindFirst.mockResolvedValue({ source: "online", occurredAt: new Date() });
    const desk = await POST(request("undo", { rsvpId: rsvp.id }));
    expect(desk.status).toBe(409);
    expect((await desk.json()).error).toMatch(/only undo check-ins it made in the last 10 minutes/);
    expect(mocks.updateMany).not.toHaveBeenCalled();

    mocks.checkInEventFindFirst.mockResolvedValue({ source: "venue-station", occurredAt: new Date(Date.now() - 11 * 60_000) });
    expect((await POST(request("undo", { rsvpId: rsvp.id }))).status).toBe(409);
    expect(mocks.updateMany).not.toHaveBeenCalled();

    mocks.checkInEventFindFirst.mockResolvedValue({ source: "venue-station", occurredAt: new Date(Date.now() - 60_000) });
    mocks.updateMany.mockResolvedValue({ count: 1 });
    const own = await POST(request("undo", { rsvpId: rsvp.id }));
    expect(own.status).toBe(200);
    expect(mocks.checkInEventCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ action: "CHECK_IN_UNDONE", source: "venue-station" }) });
  });
  it("counts every unlock against its address first, and reads the session whether or not there is a station", async () => {
    mocks.rateLimit.mockImplementation(async (bucket: string) => bucket !== "checkinStationUnlockIp");
    expect((await POST(request("unlock", { pin: "12345678" }))).status).toBe(429);
    expect(mocks.earlierUnlock).not.toHaveBeenCalled();
    expect(mocks.auth).not.toHaveBeenCalled();
    expect(mocks.eventFind).toHaveBeenCalledTimes(1);

    mocks.rateLimit.mockResolvedValue(true);
    mocks.verifyPin.mockResolvedValue(false);
    mocks.auth.mockResolvedValue({ user: { id: "user_1" } });
    mocks.eventFind.mockResolvedValueOnce({ ...event, checkInStationPinHash: null });
    expect((await POST(request("unlock", { pin: "12345678" }))).status).toBe(401);
    // The same session read and access check as at a live station; the answer is ignored.
    expect(mocks.auth).toHaveBeenCalledTimes(1);
    expect(mocks.canAccessEvent).toHaveBeenCalledTimes(1);
    expect(mocks.recordHit).toHaveBeenCalledWith("checkinStationPinIpFailures", expect.stringMatching(/^ip:203\.0\.113\.9:event:s[0-9a-f]{24}:v0$/));
  });
});
