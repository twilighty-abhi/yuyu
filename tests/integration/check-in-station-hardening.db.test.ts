import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { EventPrivacyType, EventStatus, RegistrationFieldType, RsvpStatus } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/*
 * The PIN door station (app/api/check-in/station/route.ts) through the real
 * route and the real limiter (docs/SECURITY.md):
 * - the wrong-PIN ceiling is reserved before the PIN is compared, so parallel
 *   guesses can't overshoot it, and a new PIN reopens a locked station;
 * - search matches names or one whole email, never a part of one, and only a
 *   scanned guest's registration answers are shown;
 * - "no station" answers exactly like a wrong PIN; 429 says when to retry;
 *   unlocks are audited; draft or cancelled events have no station;
 * - the waitlist override follows the organiser's station override switch.
 */

const stationCookie = vi.hoisted(() => ({ value: "" }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => (stationCookie.value ? { value: stationCookie.value } : undefined) }),
  headers: async () => new Headers(),
}));

import { prisma } from "@/lib/db";
import { POST as stationPost } from "@/app/api/check-in/station/route";
import { CHECK_IN_STATION_COOKIE } from "@/lib/checkInStation";

const suffix = randomUUID().replaceAll("-", "").slice(0, 16);
const orgSlug = `station-hard-${suffix}`;
let organisationId = "";
let sequence = 0;
/** A fresh address block per run, so limiter keys left by an earlier run never matter. */
const net = (Number.parseInt(suffix.slice(0, 4), 16) % 200) + 20;
let hostSeq = 0;
const nextIp = () => `10.${net}.${Math.floor((hostSeq += 1) / 250)}.${hostSeq % 250}`;

process.env.TRUSTED_PROXY_IP_HEADER = "x-real-ip";

async function makeEvent(pin: string | null, extra: { status?: EventStatus; stationCanOverrideCapacity?: boolean } = {}) {
  sequence += 1;
  const start = new Date(Date.now() + 3_600_000);
  return prisma.event.create({
    data: {
      organisationId,
      title: `Station ${sequence}`,
      slug: `station-${sequence}-${suffix}`,
      startDateTime: start,
      endDateTime: new Date(start.getTime() + 6 * 3_600_000),
      timezone: "UTC",
      status: extra.status ?? EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      checkInStationPinHash: pin ? await bcrypt.hash(pin, 4) : null,
      stationCanOverrideCapacity: extra.stationCanOverrideCapacity ?? false,
      page: { create: { isPublished: true } },
    },
  });
}

function call(eventSlug: string, body: Record<string, unknown>, ip = nextIp()) {
  return stationPost(new Request("https://lab.example.test/api/check-in/station", { method: "POST", headers: { "content-type": "application/json", "x-real-ip": ip }, body: JSON.stringify({ organisationSlug: orgSlug, eventSlug, ...body }) }));
}

async function unlock(eventSlug: string, pin: string) {
  const response = await call(eventSlug, { action: "unlock", pin });
  const cookie = response.headers.get("set-cookie") ?? "";
  const match = cookie.match(new RegExp(`${CHECK_IN_STATION_COOKIE.replaceAll(".", "\\.")}=([^;]+)`));
  if (match) stationCookie.value = match[1]!;
  return response.status;
}

async function answer(response: Response) {
  return { status: response.status, body: await response.json() };
}

describe.sequential("PIN door station hardening", () => {
  beforeAll(async () => {
    organisationId = (await prisma.organisation.create({ data: { name: `Station hardening ${suffix}`, slug: orgSlug } })).id;
  });

  afterAll(async () => {
    if (organisationId) {
      await prisma.auditEvent.deleteMany({ where: { organisationId } });
      await prisma.rSVP.deleteMany({ where: { event: { organisationId } } });
      await prisma.organisation.delete({ where: { id: organisationId } });
    }
    await prisma.$disconnect();
  });

  it("never evaluates more than the 50-per-hour ceiling of parallel wrong PINs", async () => {
    const event = await makeEvent("24681357");
    const responses = await Promise.all(Array.from({ length: 90 }, (_, index) => call(event.slug, { action: "unlock", pin: String(10_000_000 + index) })));
    const statuses = responses.map((response) => response.status);
    expect(statuses.filter((status) => status === 401).length).toBeLessThanOrEqual(50);
    const locked = responses.find((response) => response.status === 429);
    expect(locked?.headers.get("retry-after")).toBe("60");
  });

  it("a new PIN reopens a station locked by wrong PINs, and the lock is audited with its PIN version", async () => {
    const event = await makeEvent("11223344");
    for (let index = 0; index < 50; index += 1) await call(event.slug, { action: "unlock", pin: String(20_000_000 + index) });
    const correct = await call(event.slug, { action: "unlock", pin: "11223344" });
    expect(correct.status).toBe(429);
    expect(await prisma.auditEvent.findFirst({ where: { action: "CHECK_IN_STATION_PIN_LOCKED", targetId: event.id }, select: { metadata: true } })).toEqual({ metadata: { version: event.checkInStationSecretVersion } });
    // What createOrRotateCheckInStation writes.
    await prisma.event.update({ where: { id: event.id }, data: { checkInStationPinHash: await bcrypt.hash("55667788", 4), checkInStationSecretVersion: { increment: 1 } } });
    expect((await call(event.slug, { action: "unlock", pin: "55667788" })).status).toBe(200);
  });

  it("a right PIN does not count against the ceiling, and each unlock is audited without the PIN", async () => {
    const event = await makeEvent("31415926");
    for (let index = 0; index < 55; index += 1) expect(await unlock(event.slug, "31415926")).toBe(200);
    const audits = await prisma.auditEvent.findMany({ where: { action: "CHECK_IN_STATION_UNLOCKED", targetId: event.id }, select: { actorUserId: true, organisationId: true, metadata: true } });
    expect(audits).toHaveLength(55);
    expect(audits[0]).toEqual({ actorUserId: null, organisationId, metadata: null });
  });

  it("answers a missing, switched-off, draft or cancelled station exactly like a wrong PIN", async () => {
    const live = await makeEvent("27182818");
    const off = await makeEvent(null);
    const draft = await makeEvent("27182818", { status: EventStatus.DRAFT });
    const cancelled = await makeEvent("27182818", { status: EventStatus.CANCELLED });
    const wrong = await answer(await call(live.slug, { action: "unlock", pin: "00000000" }));
    expect(wrong).toEqual({ status: 401, body: { ok: false, error: "Unable to open this check-in station." } });
    for (const slug of [off.slug, draft.slug, cancelled.slug, `missing-${suffix}`]) {
      expect(await answer(await call(slug, { action: "unlock", pin: "27182818" }))).toEqual(wrong);
    }
    // Other actions: like a missing proof.
    stationCookie.value = "";
    const noProof = await answer(await call(live.slug, { action: "bootstrap" }));
    expect(noProof.status).toBe(401);
    expect(await answer(await call(draft.slug, { action: "bootstrap" }))).toEqual(noProof);
  });

  it("limits attempts at a station that doesn't exist exactly like one that does", async () => {
    const live = await makeEvent("16180339");
    const ip = nextIp();
    const statuses = async (slug: string, times: number) => {
      const seen: number[] = [];
      for (let index = 0; index < times; index += 1) seen.push((await call(slug, { action: "unlock", pin: "00000000" }, ip)).status);
      return seen;
    };
    // One address spends the per-event minute on a made-up event and on a real station alike...
    const made = await statuses(`made-up-${suffix}`, 6);
    const real = await statuses(live.slug, 6);
    expect(made).toEqual([401, 401, 401, 401, 401, 429]);
    expect(real).toEqual(made);
    // ...and the next event, with or without a station, still answers 401, not 429.
    const other = await makeEvent("16180339");
    expect((await call(`another-made-up-${suffix}`, { action: "unlock", pin: "00000000" }, ip)).status).toBe(401);
    expect((await call(other.slug, { action: "unlock", pin: "00000000" }, ip)).status).toBe(401);
  });

  it("searches names or a whole email, never a part of one, and shows answers only for a scanned guest", async () => {
    const event = await makeEvent("87654321");
    const form = await prisma.eventRegistrationForm.create({ data: { eventId: event.id } });
    const phone = await prisma.eventRegistrationField.create({ data: { formId: form.id, key: "phone", label: "Mobile phone", type: RegistrationFieldType.TEXT, sortOrder: 0 } });
    const email = `zq7-private-${suffix}@example.test`;
    const rsvp = await prisma.rSVP.create({ data: { eventId: event.id, attendeeKey: `guest:${email}`, guestName: "Plain Name", guestEmail: email, status: RsvpStatus.CONFIRMED } });
    await prisma.rsvpAnswer.create({ data: { rsvpId: rsvp.id, fieldId: phone.id, valueText: "+91 90000 12345" } });
    expect(await unlock(event.slug, "87654321")).toBe(200);

    const lookup = async (query: string) => ((await (await call(event.slug, { action: "lookup", query })).json()) as { data: { rows: Array<{ rsvpId: string }> } }).data.rows.map((row) => row.rsvpId);
    expect(await lookup("Plain")).toEqual([rsvp.id]);
    expect(await lookup(`7-private-${suffix}@example.test`)).toEqual([]);
    expect(await lookup("zq7-private")).toEqual([]);
    expect(await lookup(email.toUpperCase())).toEqual([rsvp.id]);

    const searched = await (await call(event.slug, { action: "previewRsvp", rsvpId: rsvp.id })).json();
    expect(searched.data.registrationDetails).toEqual([]);
    const scanned = await (await call(event.slug, { action: "previewToken", rawInput: rsvp.checkInToken })).json();
    expect(scanned.data.registrationDetails).toEqual([{ key: "phone", label: "Mobile phone", value: "+91 90000 12345" }]);
  });

  it("checks in a waitlisted guest only when the station may override", async () => {
    const strict = await makeEvent("13572468");
    const waiting = await prisma.rSVP.create({ data: { eventId: strict.id, attendeeKey: `guest:wait-${suffix}@example.test`, guestName: "Wait Listed", guestEmail: `wait-${suffix}@example.test`, status: RsvpStatus.WAITLISTED } });
    expect(await unlock(strict.slug, "13572468")).toBe(200);
    const preview = await (await call(strict.slug, { action: "previewRsvp", rsvpId: waiting.id, force: true })).json();
    expect(preview.data.gate).toMatchObject({ ok: false, needsForce: false, blocked: true });
    expect(await (await call(strict.slug, { action: "checkInRsvp", rsvpId: waiting.id, force: true })).json()).toMatchObject({ ok: false, needsForce: false });
    expect((await prisma.rSVP.findUniqueOrThrow({ where: { id: waiting.id } })).checkedInAt).toBeNull();

    const lenient = await makeEvent("86427531", { stationCanOverrideCapacity: true });
    const allowed = await prisma.rSVP.create({ data: { eventId: lenient.id, attendeeKey: `guest:wait2-${suffix}@example.test`, guestName: "Wait Listed", guestEmail: `wait2-${suffix}@example.test`, status: RsvpStatus.WAITLISTED } });
    expect(await unlock(lenient.slug, "86427531")).toBe(200);
    expect(await (await call(lenient.slug, { action: "checkInRsvp", rsvpId: allowed.id })).json()).toMatchObject({ ok: false, needsForce: true });
    expect(await (await call(lenient.slug, { action: "checkInRsvp", rsvpId: allowed.id, force: true })).json()).toMatchObject({ ok: true });
  });
});
