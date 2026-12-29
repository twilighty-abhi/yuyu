import { randomUUID } from "node:crypto";
import { EventPrivacyType, EventStatus, MembershipRole } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const stationCookie = vi.hoisted(() => ({ value: "" }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
// The station route reaches lib/core/checkin, which imports the session helper; the station never uses a session.
vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => (stationCookie.value ? { value: stationCookie.value } : undefined) }),
  headers: async () => new Headers({ "x-real-ip": "203.0.113.9" }),
}));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));
vi.mock("@/lib/rateLimit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/rateLimit")>()),
  checkRateLimitById: async () => true,
  hasRateLimitRoom: async () => true,
  recordRateLimitHit: async () => ({ count: 1, max: 50 }),
  getClientIpFromHeaders: () => "203.0.113.9",
}));
// The page is rendered as a function; its client components are stand-ins.
vi.mock("@/components/checkin/EventCheckInClient", () => ({ EventCheckInClient: () => "desk" }));
vi.mock("@/components/checkin/CheckInStationUnlock", () => ({ CheckInStationUnlock: function CheckInStationUnlock() { return "unlock"; } }));

import { prisma } from "@/lib/db";
import { createCheckInStationProof, hashStationPin, STATION_AUTO_OFF_AFTER_END_MS } from "@/lib/checkInStation";
import { POST as stationPost } from "@/app/api/check-in/station/route";
import VenueCheckInStationPage from "@/app/[orgSlug]/[eventSlug]/check-in/page";

/*
 * The PIN door station switches itself off 7 days after the event ends
 * (lib/checkInStation.ts, docs/SECURITY.md): unlock answers exactly like a
 * turned-off station, a device unlocked earlier stops working, and the page
 * shows the same PIN form as for any other address. Moving the end date
 * later turns it back on.
 */

const PIN = "24681357";
const DAY = 24 * 60 * 60 * 1000;
const suffix = randomUUID().replaceAll("-", "");
const orgSlug = `auto-off-${suffix}`;
let organisationId = "";
let pinHash = "";

async function makeEvent(label: string, endedAgoMs: number, options: { pin?: boolean } = {}) {
  const end = new Date(Date.now() - endedAgoMs);
  return prisma.event.create({
    data: {
      organisationId,
      title: `Auto-off ${label}`,
      slug: `auto-off-${label}-${suffix}`,
      startDateTime: new Date(end.getTime() - 4 * 60 * 60 * 1000),
      endDateTime: end,
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      checkInStationPinHash: options.pin === false ? null : pinHash,
      page: { create: { isPublished: true } },
    },
  });
}

async function call(event: { slug: string }, body: Record<string, unknown>) {
  const response = await stationPost(new Request("https://events.example.test/api/check-in/station", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ organisationSlug: orgSlug, eventSlug: event.slug, ...body }),
  }));
  return { status: response.status, body: await response.json() };
}

function renderPage(event: { slug: string }) {
  return VenueCheckInStationPage({ params: Promise.resolve({ orgSlug, eventSlug: event.slug }), searchParams: Promise.resolve({}) });
}

/** Whether the page rendered only the PIN form (nothing about the event). */
async function showsUnlockForm(event: { slug: string }) {
  const page = (await renderPage(event)) as { props: { children: unknown } };
  const child = page.props.children as { type?: { name?: string }; props?: Record<string, unknown> } | unknown[];
  if (Array.isArray(child)) return false;
  return child.type?.name === "CheckInStationUnlock" && JSON.stringify(child.props) === JSON.stringify({ organisationSlug: orgSlug, eventSlug: event.slug });
}

beforeAll(async () => {
  pinHash = await hashStationPin(PIN);
  const owner = await prisma.user.create({ data: { email: `auto-off-${suffix}@example.test`, name: "Auto Off", emailVerified: new Date() } });
  const org = await prisma.organisation.create({ data: { name: `Auto off ${suffix}`, slug: orgSlug, memberships: { create: [{ userId: owner.id, role: MembershipRole.OWNER }] } } });
  organisationId = org.id;
});

beforeEach(() => {
  stationCookie.value = "";
});

afterAll(async () => {
  if (organisationId) await prisma.organisation.deleteMany({ where: { id: organisationId } });
  await prisma.user.deleteMany({ where: { email: `auto-off-${suffix}@example.test` } });
  await prisma.$disconnect();
});

describe("door station auto-off", () => {
  it("keeps working up to 7 days after the event ends", async () => {
    const event = await makeEvent("recent", 6 * DAY);
    expect(await call(event, { action: "unlock", pin: PIN })).toEqual({ status: 200, body: { ok: true } });
    stationCookie.value = createCheckInStationProof(event.id, event.checkInStationSecretVersion);
    expect((await call(event, { action: "bootstrap" })).status).toBe(200);
    expect(await showsUnlockForm(event)).toBe(false);
  });

  it("refuses unlock after the cutoff with the same answer as a turned-off station", async () => {
    const expired = await makeEvent("expired", STATION_AUTO_OFF_AFTER_END_MS + 60_000);
    const off = await makeEvent("off", 60_000, { pin: false });
    const disabled = await call(off, { action: "unlock", pin: PIN });
    expect(disabled.status).toBe(401);
    expect(await call(expired, { action: "unlock", pin: PIN })).toEqual(disabled);
    // A wrong PIN gets the same answer too: the real PIN is never checked.
    expect(await call(expired, { action: "unlock", pin: "00000000" })).toEqual(disabled);
  });

  it("stops a device unlocked before the cutoff, on the API and the page", async () => {
    const event = await makeEvent("open-device", STATION_AUTO_OFF_AFTER_END_MS + 60_000);
    const off = await makeEvent("open-device-off", 60_000, { pin: false });
    // A proof made while the station still worked is still signed and in date.
    stationCookie.value = createCheckInStationProof(event.id, event.checkInStationSecretVersion);
    const disabled = await call(off, { action: "bootstrap" });
    expect(await call(event, { action: "bootstrap" })).toEqual(disabled);
    expect(await call(event, { action: "lookup", query: "anyone" })).toEqual(await call(off, { action: "lookup", query: "anyone" }));
    expect(await showsUnlockForm(event)).toBe(true);
    expect(await showsUnlockForm(off)).toBe(true);
  });

  it("turns back on when the event's end date moves later", async () => {
    const event = await makeEvent("extended", 30 * DAY);
    stationCookie.value = createCheckInStationProof(event.id, event.checkInStationSecretVersion);
    expect(await showsUnlockForm(event)).toBe(true);
    await prisma.event.update({ where: { id: event.id }, data: { endDateTime: new Date(Date.now() + DAY) } });
    expect(await call(event, { action: "unlock", pin: PIN })).toEqual({ status: 200, body: { ok: true } });
    expect(await showsUnlockForm(event)).toBe(false);
  });
});
