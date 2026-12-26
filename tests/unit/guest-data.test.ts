import { readFileSync } from "node:fs";
import { RsvpStatus } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Guests' data requests (roadmap 2.2, docs/ACCOUNT_DELETION.md#guests-without-an-account):
 * the pure rules, the email, the payload check, the routes' protections and
 * the Server Actions' rate limits. Data, ownership and concurrency are in
 * tests/integration/guest-data.db.test.ts.
 */

const mocks = vi.hoisted(() => ({
  checkRateLimitById: vi.fn(async () => true),
  isTokenActionRateLimited: vi.fn(async () => false),
  requestGuestDataLink: vi.fn(),
  cancelGuestRegistration: vi.fn(),
  cancelGuestBooking: vi.fn(),
  removeGuestDetails: vi.fn(),
  after: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ prisma: {} }));
vi.mock("next/server", () => ({ after: mocks.after }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "x-forwarded-for": "203.0.113.9" }) }));
vi.mock("@/lib/rateLimit", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/rateLimit")>()), checkRateLimitById: mocks.checkRateLimitById }));
vi.mock("@/lib/actionRateLimit", () => ({ isTokenActionRateLimited: mocks.isTokenActionRateLimited }));
vi.mock("@/lib/core/guestData", async () => ({
  guestDataRequestSchema: (await import("@/lib/zod")).z.object({ email: (await import("@/lib/zod")).z.string().trim().email().max(254) }).strict(),
  requestGuestDataLink: mocks.requestGuestDataLink,
  cancelGuestRegistration: mocks.cancelGuestRegistration,
  cancelGuestBooking: mocks.cancelGuestBooking,
  removeGuestDetails: mocks.removeGuestDetails,
}));

import {
  GUEST_DATA_LINK_TTL_MS,
  GUEST_DATA_REQUEST_REPLY,
  GUEST_DATA_RESEND_MS,
  generateGuestDataToken,
  guestAttendeeKey,
  guestBookingAction,
  guestDataIdentifier,
  guestDataPath,
  guestRegistrationAction,
  hashGuestDataToken,
  isGuestDataTokenShape,
  normaliseGuestAddress,
} from "@/lib/guestData/rules";
import { buildGuestDataLinkEmail } from "@/lib/email/accountLifecycle";
import { ACCOUNT_LIFECYCLE_CAPABILITY_KINDS, ACCOUNT_LIFECYCLE_OUTBOX_KINDS, asGuestDataLinkPayload, GUEST_DATA_LINK_KIND } from "@/lib/accountLifecycleMail";
import { emailCategoryOf } from "@/lib/email/categories";
import { ACCOUNT_OUTBOX_KINDS, BULK_OUTBOX_KINDS, OUTBOX_KINDS_ADDED_AFTER_1_1 } from "@/lib/outbox";
import { isReservedOrganisationSlug } from "@/lib/reservedSlugs";
import { cancelGuestBookingAction, cancelGuestRegistrationAction, removeGuestDetailsAction, requestGuestDataLinkAction } from "@/app/actions/guest-data";

const now = new Date("2027-03-10T12:00:00.000Z");
const later = new Date("2027-03-11T12:00:00.000Z");
const earlier = new Date("2027-03-09T12:00:00.000Z");

describe("guest data rules", () => {
  it("makes 256-bit link tokens and stores only their SHA-256 digest", () => {
    const first = generateGuestDataToken();
    const second = generateGuestDataToken();
    expect(first.raw).not.toBe(second.raw);
    expect(isGuestDataTokenShape(first.raw)).toBe(true);
    expect(Buffer.from(first.raw, "base64url")).toHaveLength(32);
    expect(first.hash).toBe(hashGuestDataToken(first.raw));
    expect(first.hash).toMatch(/^[a-f0-9]{64}$/);
    expect(first.hash).not.toContain(first.raw);
  });

  it("refuses malformed tokens before any lookup", () => {
    for (const value of [undefined, null, 42, "", "short", "A".repeat(42), "A".repeat(44), `${"A".repeat(42)}=`, `${"A".repeat(42)}/`, "a".repeat(64)]) {
      expect(isGuestDataTokenShape(value), String(value)).toBe(false);
    }
  });

  it("keys links and guest registrations by the trimmed, lower-case address", () => {
    expect(normaliseGuestAddress("  Person@Example.ORG ")).toBe("person@example.org");
    expect(guestDataIdentifier(" Person@Example.org")).toBe("guest-data:person@example.org");
    expect(guestAttendeeKey("Person@Example.org ")).toBe("guest:person@example.org");
    const raw = generateGuestDataToken().raw;
    expect(guestDataPath(raw)).toBe(`/my-data/${raw}`);
  });

  it("lasts one hour and holds back a repeat request for five minutes", () => {
    expect(GUEST_DATA_LINK_TTL_MS).toBe(60 * 60_000);
    expect(GUEST_DATA_RESEND_MS).toBe(5 * 60_000);
    expect(GUEST_DATA_REQUEST_REPLY).toMatch(/^If there are registrations made with that address/);
  });

  it("offers cancel for upcoming registrations and remove for ended ones", () => {
    const base = { status: RsvpStatus.CONFIRMED, checkedInAt: null, isCrew: false };
    expect(guestRegistrationAction({ ...base, endsAt: later }, now)).toBe("cancel");
    expect(guestRegistrationAction({ ...base, status: RsvpStatus.WAITLISTED, endsAt: later }, now)).toBe("cancel");
    expect(guestRegistrationAction({ ...base, status: RsvpStatus.PENDING_APPROVAL, endsAt: later }, now)).toBe("cancel");
    expect(guestRegistrationAction({ ...base, endsAt: earlier }, now)).toBe("remove");
    expect(guestRegistrationAction({ ...base, endsAt: now }, now)).toBe("remove");
    // Ended events: everything can have its details removed, whatever the status.
    expect(guestRegistrationAction({ status: RsvpStatus.REJECTED, checkedInAt: earlier, isCrew: true, endsAt: earlier }, now)).toBe("remove");
  });

  it("leaves crew places, declined and checked-in registrations of a running event alone", () => {
    const base = { status: RsvpStatus.CONFIRMED, checkedInAt: null, isCrew: false, endsAt: later };
    expect(guestRegistrationAction({ ...base, isCrew: true }, now)).toBe("crew");
    expect(guestRegistrationAction({ ...base, sponsorStaff: true }, now)).toBe("staff_pass");
    expect(guestRegistrationAction({ ...base, sponsorStaff: true, endsAt: earlier }, now)).toBe("remove");
    expect(guestRegistrationAction({ ...base, status: RsvpStatus.REJECTED }, now)).toBe("declined");
    expect(guestRegistrationAction({ ...base, checkedInAt: earlier }, now)).toBe("checked_in");
  });

  it("cancels a booking while its group runs and removes details once it has ended", () => {
    expect(guestBookingAction(later, now)).toBe("cancel");
    expect(guestBookingAction(earlier, now)).toBe("remove");
    expect(guestBookingAction(now, now)).toBe("remove");
  });
});

describe("guest data email", () => {
  const linkUrl = `https://events.example.test/my-data/${"A".repeat(43)}`;

  it("carries the link, the expiry and what ignoring it does", () => {
    const email = buildGuestDataLinkEmail({ linkUrl, expiresAt: new Date("2027-03-10T13:00:00.000Z") }, "Yuyu");
    expect(email.subject).toBe("Your registrations on Yuyu");
    expect(email.text).toContain(linkUrl);
    expect(email.html).toContain(linkUrl);
    expect(email.text).toContain("13:00 UTC");
    expect(email.text).toContain("ignore this email: nothing changes");
    expect(email.text).toContain("don't forward it");
    expect(`${email.text}${email.html}`.toLowerCase()).not.toContain("unsubscribe");
  });

  it("escapes the instance name in HTML", () => {
    const email = buildGuestDataLinkEmail({ linkUrl, expiresAt: now }, "<b>Events</b>");
    expect(email.html).not.toContain("<b>Events</b>");
    expect(email.html).toContain("&lt;b&gt;Events&lt;/b&gt;");
  });

  it("checks the payload strictly", () => {
    const expiresAt = now.toISOString();
    expect(asGuestDataLinkPayload({ to: "person@example.test", linkUrl, expiresAt })).toEqual({ to: "person@example.test", linkUrl, expiresAt });
    expect(asGuestDataLinkPayload({ to: "person@example.test", linkUrl: "javascript:alert(1)", expiresAt })).toBeNull();
    expect(asGuestDataLinkPayload({ to: "not an address", linkUrl, expiresAt })).toBeNull();
    expect(asGuestDataLinkPayload({ to: "person@example.test", linkUrl, expiresAt: "soon" })).toBeNull();
    expect(asGuestDataLinkPayload(null)).toBeNull();
    expect(asGuestDataLinkPayload([])).toBeNull();
  });

  it("is essential, sent first, never bulk, removed after delivery and requeued across releases", () => {
    expect(emailCategoryOf(GUEST_DATA_LINK_KIND)).toBe("essential");
    expect(ACCOUNT_LIFECYCLE_OUTBOX_KINDS).toContain(GUEST_DATA_LINK_KIND);
    expect(ACCOUNT_LIFECYCLE_CAPABILITY_KINDS).toContain(GUEST_DATA_LINK_KIND);
    expect(ACCOUNT_OUTBOX_KINDS).toContain(GUEST_DATA_LINK_KIND);
    expect(OUTBOX_KINDS_ADDED_AFTER_1_1).toContain(GUEST_DATA_LINK_KIND);
    expect(BULK_OUTBOX_KINDS).not.toContain(GUEST_DATA_LINK_KIND);
  });
});

describe("guest data routes", () => {
  it("reserves the path so no organisation slug can take it", () => {
    expect(isReservedOrganisationSlug("my-data")).toBe(true);
  });

  it("never stores, indexes or leaks the linked page", () => {
    const proxy = readFileSync("proxy.ts", "utf8");
    expect(proxy).toContain("/^\\/my-data\\/[^/]+\\/?$/.test(pathname)");
    const config = readFileSync("next.config.ts", "utf8");
    expect(config).toMatch(/source: "\/my-data\/:token",\s*headers: \[\{ key: "Referrer-Policy", value: "no-referrer" \}\]/);
    const page = readFileSync("app/my-data/[token]/page.tsx", "utf8");
    expect(page).toContain('robots: { index: false, follow: false }');
    expect(page).toContain('referrer: "no-referrer"');
    expect(page).toContain('export const dynamic = "force-dynamic"');
    expect(readFileSync("app/robots.ts", "utf8")).toContain('"/my-data/"');
  });
});

describe("guest data actions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.checkRateLimitById.mockResolvedValue(true);
    mocks.isTokenActionRateLimited.mockResolvedValue(false);
  });

  /** Runs the work the action handed to after(), as Next does once the response has gone. */
  async function runAfterWork() {
    for (const [task] of mocks.after.mock.calls as unknown as Array<[() => Promise<void>]>) await task();
  }

  it("limits requests per client address and per mailbox before the core runs", async () => {
    mocks.requestGuestDataLink.mockResolvedValue({ ok: true, data: { message: GUEST_DATA_REQUEST_REPLY } });
    await expect(requestGuestDataLinkAction({ email: "First.Last+news@GoogleMail.com" })).resolves.toEqual({ ok: true, data: { message: GUEST_DATA_REQUEST_REPLY } });
    const keys = mocks.checkRateLimitById.mock.calls.map((call) => (call as unknown as [string, string]).join(" "));
    expect(keys.some((key) => key.startsWith("guestDataRequestIp ip:"))).toBe(true);
    const mailbox = keys.find((key) => key.startsWith("guestDataRequestEmail mailbox:"));
    expect(mailbox).toBeDefined();
    // Keyed by the delivering mailbox, hashed: the address never reaches the rate-limit store.
    expect(mailbox).not.toContain("@");
    mocks.checkRateLimitById.mockClear();
    await requestGuestDataLinkAction({ email: "firstlast@gmail.com" });
    expect((mocks.checkRateLimitById.mock.calls as unknown as Array<[string, string]>).find(([bucket]) => bucket === "guestDataRequestEmail")?.join(" ")).toBe(mailbox);

    mocks.requestGuestDataLink.mockClear();
    mocks.after.mockClear();
    mocks.checkRateLimitById.mockResolvedValueOnce(false);
    const limited = await requestGuestDataLinkAction({ email: "person@example.test" });
    expect(limited).toEqual({ ok: false, error: "Too many requests. Please try again later." });
    expect(mocks.after).not.toHaveBeenCalled();
    expect(mocks.requestGuestDataLink).not.toHaveBeenCalled();
  });

  it("answers before looking the address up, and looks it up after the response", async () => {
    mocks.requestGuestDataLink.mockImplementation(() => new Promise(() => {}));
    await expect(requestGuestDataLinkAction({ email: " Person@Example.test " })).resolves.toEqual({ ok: true, data: { message: GUEST_DATA_REQUEST_REPLY } });
    // The core has not run when the answer is ready: its work cannot change the answer or its timing.
    expect(mocks.requestGuestDataLink).not.toHaveBeenCalled();
    expect(mocks.after).toHaveBeenCalledTimes(1);
    mocks.requestGuestDataLink.mockResolvedValue({ ok: true, data: { message: GUEST_DATA_REQUEST_REPLY } });
    await runAfterWork();
    expect(mocks.requestGuestDataLink).toHaveBeenCalledWith({ email: "Person@Example.test" });
  });

  it("refuses an invalid address without queuing any work", async () => {
    await expect(requestGuestDataLinkAction({ email: "not an address" })).resolves.toEqual({ ok: false, error: "Enter a valid email address." });
    await expect(requestGuestDataLinkAction({ email: "person@example.test", extra: 1 })).resolves.toEqual({ ok: false, error: "Enter a valid email address." });
    expect(mocks.after).not.toHaveBeenCalled();
  });

  it("gives the same answer when the lookup fails, and logs no address", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.requestGuestDataLink.mockRejectedValue(new Error("database down: person@example.test"));
    const result = await requestGuestDataLinkAction({ email: "person@example.test" });
    expect(result).toEqual({ ok: true, data: { message: GUEST_DATA_REQUEST_REPLY } });
    await expect(runAfterWork()).resolves.toBeUndefined();
    expect(errors).toHaveBeenCalled();
    expect(JSON.stringify(errors.mock.calls)).not.toContain("person@example.test");
    errors.mockRestore();
  });

  it("limits linked actions per link and passes only the rest of the input to the core", async () => {
    const token = generateGuestDataToken().raw;
    mocks.cancelGuestRegistration.mockResolvedValue({ ok: true, data: { cancelled: true } });
    mocks.cancelGuestBooking.mockResolvedValue({ ok: true, data: { cancelled: 2, kept: [] } });
    mocks.removeGuestDetails.mockResolvedValue({ ok: true, data: { registrations: 1, bookings: 0 } });
    await cancelGuestRegistrationAction({ token, rsvpId: "r1" });
    await cancelGuestBookingAction({ token, bookingId: "b1" });
    await removeGuestDetailsAction({ token, rsvpIds: ["r2"] });
    expect(mocks.isTokenActionRateLimited).toHaveBeenCalledWith("guestDataAction", "guestDataActionIp", token);
    expect(mocks.cancelGuestRegistration).toHaveBeenCalledWith(token, { rsvpId: "r1" });
    expect(mocks.cancelGuestBooking).toHaveBeenCalledWith(token, { bookingId: "b1" });
    expect(mocks.removeGuestDetails).toHaveBeenCalledWith(token, { rsvpIds: ["r2"] });

    mocks.isTokenActionRateLimited.mockResolvedValueOnce(true);
    mocks.cancelGuestRegistration.mockClear();
    expect(await cancelGuestRegistrationAction({ token, rsvpId: "r1" })).toEqual({ ok: false, error: "Too many requests. Please try again later." });
    expect(mocks.cancelGuestRegistration).not.toHaveBeenCalled();
    expect((await removeGuestDetailsAction({ rsvpIds: ["r1"] })).ok).toBe(false);
    expect((await removeGuestDetailsAction("nope")).ok).toBe(false);
  });
});
