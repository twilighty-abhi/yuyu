import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EventPrivacyType, EventStatus, RsvpStatus } from "@prisma/client";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
vi.mock("next/server", async (importOriginal) => ({ ...(await importOriginal<typeof import("next/server")>()), after: vi.fn() }));
const webhooks = vi.hoisted(() => ({ emit: vi.fn() }));
vi.mock("@/lib/webhooks/emit", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/webhooks/emit")>()), emitWebhookEvent: webhooks.emit }));
// Per-client limits: a test can mark a client as over its route write limit or its email cap.
const limits = vi.hoisted(() => ({ blockedWrite: new Set<string>(), blockedEmail: new Set<string>(), emailReleases: 0 }));
vi.mock("@/lib/rateLimit", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/rateLimit")>();
  return {
    ...original,
    checkRateLimitById: async (bucket: Parameters<typeof original.checkRateLimitById>[0], id: string) => !(bucket === "apiWrite" && limits.blockedWrite.has(id)),
    recordRateLimitHit: async (bucket: Parameters<typeof original.recordRateLimitHit>[0], id: string) =>
      bucket === "apiConfirmationEmail" && limits.blockedEmail.has(id) ? { count: 201, max: 200 } : { count: 1, max: 200 },
    releaseRateLimitHit: async (bucket: Parameters<typeof original.releaseRateLimitHit>[0]) => {
      if (bucket === "apiConfirmationEmail") limits.emailReleases += 1;
    },
  };
});

import { prisma } from "@/lib/db";
import { generateApiCredential } from "@/lib/api/v1/credentials";
import { apiClientRateLimitKey } from "@/lib/api/v1/clientKey";
import { idempotencyKeyDigest, writeRequestDigest } from "@/lib/api/v1/idempotencyKey";
import { runIdempotentWrite } from "@/lib/api/v1/idempotency";
import { classifyCoreFailure } from "@/lib/api/v1/writeResults";
import { REGISTRATION_BUSY_MESSAGE } from "@/lib/transactionBusy";
import { POST as createEventRoute } from "@/app/api/v1/events/route";
import { PATCH as updateEventRoute } from "@/app/api/v1/events/[eventId]/route";
import { POST as publishRoute } from "@/app/api/v1/events/[eventId]/publish/route";
import { POST as registerRoute } from "@/app/api/v1/events/[eventId]/registrations/route";
import { POST as approveRoute } from "@/app/api/v1/events/[eventId]/registrations/[registrationId]/approve/route";
import { POST as rejectRoute } from "@/app/api/v1/events/[eventId]/registrations/[registrationId]/reject/route";
import { POST as promoteRoute } from "@/app/api/v1/events/[eventId]/registrations/[registrationId]/promote/route";
import { POST as cancelRoute } from "@/app/api/v1/events/[eventId]/registrations/[registrationId]/cancel/route";
import { POST as checkInRoute } from "@/app/api/v1/events/[eventId]/registrations/[registrationId]/check-in/route";
import { POST as undoRoute } from "@/app/api/v1/events/[eventId]/registrations/[registrationId]/undo-check-in/route";

/*
 * Machine API writes (docs/API.md#writes), through the route handlers: each
 * write needs its scope and an Idempotency-Key, runs once per key, stays in
 * the client's organisation, goes through the shared core (capacity,
 * waitlist, approval, duplicates, event groups, drafts), is audited with the
 * client as actor, emails guests only with notify, and never returns a
 * ticket link, a name or an email.
 */

const suffix = randomUUID().replaceAll("-", "").slice(0, 16);
const ids = { orgA: "", orgB: "", clientA: "", clientB: "", readOnly: "", eventsOnly: "" };
const tokens: Record<string, string> = {};
const emails: string[] = [];
const ALL_WRITE = ["registrations:write", "registrations:manage", "checkins:write", "events:write", "events:publish", "registrations:read"];

async function apiClient(name: string, organisationId: string, scopes: string[]) {
  const created = await prisma.apiClient.create({ data: { organisationId, name, scopes: { create: scopes.map((scope) => ({ scope })) } } });
  const credentialId = `cr${randomUUID().replaceAll("-", "").slice(0, 30)}`;
  const credential = generateApiCredential(credentialId);
  await prisma.apiCredential.create({ data: { id: credentialId, apiClientId: created.id, name: "Primary", secretHash: credential.secretHash } });
  tokens[name] = credential.token;
  return created.id;
}

type Route<P> = (request: Request, context: { params: Promise<P> }) => Promise<Response>;
type Body = { data: Record<string, unknown>; error: { code: string; message: string; fieldErrors?: Record<string, string[]> } };

async function call<P extends Record<string, string>>(
  route: Route<P>,
  path: string,
  params: P,
  options: { token?: string; key?: string | null; body?: unknown; method?: string; rawBody?: string } = {},
) {
  const headers: Record<string, string> = { Authorization: `Bearer ${options.token ?? tokens.A}`, "Content-Type": "application/json" };
  if (options.key !== null) headers["Idempotency-Key"] = options.key ?? randomUUID();
  const body = options.rawBody ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
  const response = await route(new Request(`https://yuyu.test${path}`, { method: options.method ?? "POST", headers, body }), { params: Promise.resolve(params) });
  const text = await response.text();
  return { status: response.status, headers: response.headers, text, json: text ? (JSON.parse(text) as Body) : null };
}

const register = (eventId: string, body: unknown, options: Parameters<typeof call>[3] = {}) =>
  call(registerRoute, `/api/v1/events/${eventId}/registrations`, { eventId }, { ...options, body });
const onRegistration = (route: Route<{ eventId: string; registrationId: string }>, action: string, eventId: string, registrationId: string, body: unknown = {}, options: Parameters<typeof call>[3] = {}) =>
  call(route, `/api/v1/events/${eventId}/registrations/${registrationId}/${action}`, { eventId, registrationId }, { ...options, body });

function email(label: string) {
  const value = `${label}-${randomUUID().slice(0, 6)}-${suffix}@example.test`;
  emails.push(value);
  return value;
}

async function makeEvent(organisationId: string, overrides: Partial<{ capacity: number | null; privacyType: EventPrivacyType; status: EventStatus; eventGroupId: string }> = {}) {
  const status = overrides.status ?? EventStatus.PUBLISHED;
  return prisma.event.create({ data: {
    organisationId,
    title: `API writes ${suffix}`,
    slug: `api-writes-${randomUUID().slice(0, 8)}`,
    startDateTime: new Date("2035-01-01T10:00:00.000Z"),
    endDateTime: new Date("2035-01-01T12:00:00.000Z"),
    timezone: "UTC",
    location: "Main hall",
    status,
    privacyType: overrides.privacyType ?? EventPrivacyType.PUBLIC,
    capacity: overrides.capacity ?? null,
    ...(overrides.eventGroupId ? { eventGroupId: overrides.eventGroupId, groupRole: "ACTIVITY" as const } : {}),
    page: { create: { isPublished: status === EventStatus.PUBLISHED } },
  } });
}

async function outboxFor(to: string) {
  return prisma.outboxMessage.findMany({ where: { payload: { path: ["to"], equals: to } } });
}

/** Every field name in a JSON value, at any depth. */
function fieldNames(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(fieldNames);
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([name, child]) => [name, ...fieldNames(child)]);
}

/** No ticket link, check-in code, name or email anywhere in a response. */
function expectNoSecretsOrPeople(text: string, person?: { email: string; name: string }) {
  expect(text).not.toMatch(/token|ticket|scanCode/i);
  // "qr" is looked for in field names only: the generated ids in a response contain it by chance.
  expect(fieldNames(JSON.parse(text)).filter((name) => /qr/i.test(name))).toEqual([]);
  if (person) {
    expect(text).not.toContain(person.email);
    expect(text).not.toContain(person.name);
  }
}

describe.sequential("machine API writes", () => {
  beforeAll(async () => {
    const [orgA, orgB] = await Promise.all([
      prisma.organisation.create({ data: { name: `API writes A ${suffix}`, slug: `api-writes-a-${suffix}` } }),
      prisma.organisation.create({ data: { name: `API writes B ${suffix}`, slug: `api-writes-b-${suffix}` } }),
    ]);
    ids.orgA = orgA.id;
    ids.orgB = orgB.id;
    ids.clientA = await apiClient("A", orgA.id, ALL_WRITE);
    ids.clientB = await apiClient("B", orgB.id, ALL_WRITE);
    ids.readOnly = await apiClient("readOnly", orgA.id, ["registrations:read", "events:read", "checkins:read"]);
    ids.eventsOnly = await apiClient("eventsOnly", orgA.id, ["events:write"]);
  });

  beforeEach(() => {
    webhooks.emit.mockClear();
    limits.blockedWrite.clear();
    limits.blockedEmail.clear();
    limits.emailReleases = 0;
  });

  afterAll(async () => {
    const orgIds = [ids.orgA, ids.orgB].filter(Boolean);
    const events = await prisma.event.findMany({ where: { organisationId: { in: orgIds } }, select: { id: true } });
    for (const to of emails) await prisma.outboxMessage.deleteMany({ where: { payload: { path: ["to"], equals: to } } });
    await prisma.checkInEvent.deleteMany({ where: { rsvp: { eventId: { in: events.map((event) => event.id) } } } });
    await prisma.auditEvent.deleteMany({ where: { organisationId: { in: orgIds } } });
    await prisma.organisation.deleteMany({ where: { id: { in: orgIds } } });
    await prisma.$disconnect();
  });

  describe("every write", () => {
    it("needs a credential, the route's write scope and an Idempotency-Key", async () => {
      const event = await makeEvent(ids.orgA);
      const body = { email: email("gate"), name: "Gate Guest" };
      expect((await register(event.id, body, { token: "yuyu_live_not-a-real-credential" })).status).toBe(401);
      const noScope = await register(event.id, body, { token: tokens.readOnly });
      expect(noScope).toMatchObject({ status: 403, json: { error: { code: "INSUFFICIENT_SCOPE" } } });
      const noKey = await register(event.id, body, { key: null });
      expect(noKey).toMatchObject({ status: 400, json: { error: { code: "INVALID_REQUEST", message: expect.stringContaining("Idempotency-Key") } } });
      expect((await register(event.id, body, { key: "has space" })).status).toBe(400);
      expect(await prisma.rSVP.count({ where: { eventId: event.id } })).toBe(0);
      expect(await prisma.apiIdempotencyKey.count({ where: { apiClientId: { in: [ids.clientA, ids.readOnly] } } })).toBe(0);
    });

    it("refuses bodies that are not one strict JSON object, and query strings", async () => {
      const event = await makeEvent(ids.orgA);
      const path = `/api/v1/events/${event.id}/registrations`;
      expect((await call(registerRoute, path, { eventId: event.id }, { rawBody: "{not json" })).status).toBe(400);
      expect((await call(registerRoute, path, { eventId: event.id }, { rawBody: "[1,2]" })).status).toBe(400);
      expect((await call(registerRoute, `${path}?notify=true`, { eventId: event.id }, { body: { email: email("query"), name: "Query Guest" } })).status).toBe(400);
      expect((await call(registerRoute, path, { eventId: event.id }, { rawBody: JSON.stringify({ email: "x@example.test", name: "X", answers: { note: "y".repeat(70_000) } }) })).status).toBe(413);
      const strict = await register(event.id, { email: email("strict"), name: "Strict Guest", organisationSlug: "api-writes-b" });
      expect(strict).toMatchObject({ status: 400, json: { error: { code: "INVALID_REQUEST", fieldErrors: expect.any(Object) } } });
      expect(await prisma.rSVP.count({ where: { eventId: event.id } })).toBe(0);
    });

    it("counts against the per-client write limit before anything is claimed", async () => {
      const event = await makeEvent(ids.orgA);
      limits.blockedWrite.add(apiClientRateLimitKey(ids.clientA));
      const key = randomUUID();
      const limited = await register(event.id, { email: email("limited"), name: "Limited Guest" }, { key });
      expect(limited).toMatchObject({ status: 429, json: { error: { code: "RATE_LIMITED" } } });
      expect(limited.headers.get("Retry-After")).toBe("60");
      expect(await prisma.apiIdempotencyKey.count({ where: { apiClientId: ids.clientA, keyHash: new Uint8Array(idempotencyKeyDigest(key)) } })).toBe(0);
    });
  });

  describe("registering (registrations:write)", () => {
    it("registers through the core, answers ids and status only, audits the client and sends no email by default", async () => {
      const event = await makeEvent(ids.orgA);
      const form = await prisma.eventRegistrationForm.create({ data: { eventId: event.id } });
      await prisma.eventRegistrationField.create({ data: { formId: form.id, key: "tshirt_size", label: "T-shirt size", type: "SELECT", required: true, options: ["S", "M", "L"], sortOrder: 0 } });
      const person = { email: email("asha"), name: "Asha Example" };

      const missing = await register(event.id, { ...person });
      expect(missing).toMatchObject({ status: 400, json: { error: { code: "INVALID_REQUEST", message: "T-shirt size is required." } } });

      const created = await register(event.id, { ...person, answers: { tshirt_size: "L" } });
      expect(created).toMatchObject({ status: 201, json: { data: { status: RsvpStatus.CONFIRMED, notified: false } } });
      expect(Object.keys(created.json!.data).sort()).toEqual(["id", "notified", "status"]);
      expectNoSecretsOrPeople(created.text, person);
      const rsvpId = created.json!.data.id as string;
      const rsvp = await prisma.rSVP.findUniqueOrThrow({ where: { id: rsvpId }, include: { answers: true } });
      expect(rsvp).toMatchObject({ eventId: event.id, guestEmail: person.email, guestName: person.name, status: RsvpStatus.CONFIRMED });
      expect(rsvp.answers).toEqual([expect.objectContaining({ valueText: "L" })]);
      expect(await outboxFor(person.email)).toHaveLength(0);
      expect(webhooks.emit.mock.calls.map(([payload]) => (payload as { type: string }).type)).toContain("registration.created");
      const audit = await prisma.auditEvent.findFirstOrThrow({ where: { action: "MANUAL_RSVP_CREATED", targetId: rsvpId } });
      expect(audit).toMatchObject({ actorUserId: null, actorApiClientId: ids.clientA, organisationId: ids.orgA });
    });

    it("emails the guest only with notify, and refuses (without registering) over the client's daily cap", async () => {
      const event = await makeEvent(ids.orgA);
      const notified = { email: email("notified"), name: "Noor Example" };
      const sent = await register(event.id, { ...notified, notify: true });
      expect(sent).toMatchObject({ status: 201, json: { data: { notified: true } } });
      expect(await outboxFor(notified.email)).toHaveLength(1);

      limits.blockedEmail.add(apiClientRateLimitKey(ids.clientA));
      const capped = { email: email("capped"), name: "Cam Example" };
      const key = randomUUID();
      const refused = await register(event.id, { ...capped, notify: true }, { key });
      expect(refused).toMatchObject({ status: 429, json: { error: { code: "CONFIRMATION_EMAIL_LIMIT" } } });
      // Retry when the daily cap's window ends: at most a day away.
      const retryAfter = Number(refused.headers.get("Retry-After"));
      expect(retryAfter).toBeGreaterThanOrEqual(1);
      expect(retryAfter).toBeLessThanOrEqual(24 * 60 * 60);
      expect(await prisma.rSVP.count({ where: { eventId: event.id, guestEmail: capped.email } })).toBe(0);
      // A rate-limit answer is not stored: once the cap allows, the same key runs.
      limits.blockedEmail.clear();
      const retried = await register(event.id, { ...capped, notify: true }, { key });
      expect(retried).toMatchObject({ status: 201, json: { data: { notified: true } } });
      expect(retried.headers.get("Idempotent-Replayed")).toBeNull();
    });

    it("keeps capacity, waitlist, approval and duplicate rules", async () => {
      const full = await makeEvent(ids.orgA, { capacity: 1 });
      expect((await register(full.id, { email: email("first"), name: "First Guest" })).json!.data.status).toBe(RsvpStatus.CONFIRMED);
      expect((await register(full.id, { email: email("second"), name: "Second Guest" })).json!.data.status).toBe(RsvpStatus.WAITLISTED);
      const approval = await makeEvent(ids.orgA, { privacyType: EventPrivacyType.APPROVAL_REQUIRED });
      const twice = { email: email("twice"), name: "Twice Guest" };
      expect((await register(approval.id, twice)).json!.data.status).toBe(RsvpStatus.PENDING_APPROVAL);
      expect(await register(approval.id, twice)).toMatchObject({ status: 409, json: { error: { code: "ALREADY_REGISTERED" } } });
    });

    it("refuses an event in an event group with PASS_REQUIRED", async () => {
      const group = await prisma.eventGroup.create({ data: {
        organisationId: ids.orgA, title: "Open Day", slug: `open-day-${suffix}`, timezone: "UTC",
        startDateTime: new Date("2035-01-01T09:00:00.000Z"), endDateTime: new Date("2035-01-01T18:00:00.000Z"),
      } });
      const grouped = await makeEvent(ids.orgA, { eventGroupId: group.id });
      expect(await register(grouped.id, { email: email("grouped"), name: "Grouped Guest" })).toMatchObject({ status: 409, json: { error: { code: "PASS_REQUIRED" } } });
      const rsvp = await prisma.rSVP.create({ data: { eventId: grouped.id, attendeeKey: `guest:${email("existing")}`, guestName: "Existing", status: RsvpStatus.CONFIRMED } });
      expect(await onRegistration(cancelRoute, "cancel", grouped.id, rsvp.id)).toMatchObject({ status: 409, json: { error: { code: "PASS_REQUIRED" } } });
      expect(await prisma.rSVP.count({ where: { id: rsvp.id } })).toBe(1);
    });

    it("never reaches another organisation: its events and registrations look missing", async () => {
      const eventB = await makeEvent(ids.orgB);
      const rsvpB = await prisma.rSVP.create({ data: { eventId: eventB.id, attendeeKey: `guest:${email("tenant-b")}`, guestName: "Tenant B", status: RsvpStatus.PENDING_APPROVAL } });
      const missing = { status: 404, json: { error: { code: "RESOURCE_NOT_FOUND", message: "The requested resource was not found." } } };
      expect(await register(eventB.id, { email: email("cross"), name: "Cross Guest" })).toMatchObject(missing);
      expect(await onRegistration(approveRoute, "approve", eventB.id, rsvpB.id)).toMatchObject(missing);
      expect(await onRegistration(cancelRoute, "cancel", eventB.id, rsvpB.id)).toMatchObject(missing);
      expect(await onRegistration(checkInRoute, "check-in", eventB.id, rsvpB.id, { force: true })).toMatchObject(missing);
      // Its own event with another organisation's registration id: also missing.
      const eventA = await makeEvent(ids.orgA);
      expect(await onRegistration(approveRoute, "approve", eventA.id, rsvpB.id)).toMatchObject(missing);
      expect(await onRegistration(checkInRoute, "check-in", eventA.id, rsvpB.id, { force: true })).toMatchObject(missing);
      expect(await call(updateEventRoute, `/api/v1/events/${eventB.id}`, { eventId: eventB.id }, { method: "PATCH", body: { title: "Taken over" } })).toMatchObject(missing);
      expect(await call(publishRoute, `/api/v1/events/${eventB.id}/publish`, { eventId: eventB.id })).toMatchObject(missing);
      expect(await prisma.rSVP.findUniqueOrThrow({ where: { id: rsvpB.id } })).toMatchObject({ status: RsvpStatus.PENDING_APPROVAL, checkedInAt: null });
    });
  });

  describe("idempotency", () => {
    it("answers a retry with the first response, refuses the key for another request, and stores no personal data", async () => {
      const event = await makeEvent(ids.orgA);
      const person = { email: email("retry"), name: "Rae Example" };
      const key = `order-${randomUUID()}`;
      const first = await register(event.id, person, { key });
      expect(first.status).toBe(201);
      const again = await register(event.id, { name: person.name, email: person.email }, { key });
      expect(again.status).toBe(201);
      expect(again.json).toEqual(first.json);
      expect(again.headers.get("Idempotent-Replayed")).toBe("true");
      expect(await prisma.rSVP.count({ where: { eventId: event.id } })).toBe(1);
      expect(await prisma.auditEvent.count({ where: { action: "MANUAL_RSVP_CREATED", targetId: first.json!.data.id as string } })).toBe(1);

      const reused = await register(event.id, { ...person, name: "Someone Else" }, { key });
      expect(reused).toMatchObject({ status: 422, json: { error: { code: "IDEMPOTENCY_KEY_REUSED" } } });
      // Same key on another endpoint is another request too.
      expect((await onRegistration(cancelRoute, "cancel", event.id, first.json!.data.id as string, {}, { key })).status).toBe(422);
      // Keys are per client: another client may use the same value.
      const otherEvent = await makeEvent(ids.orgB);
      expect((await register(otherEvent.id, { email: email("other-client"), name: "Other Client" }, { key, token: tokens.B })).status).toBe(201);

      const stored = await prisma.apiIdempotencyKey.findFirstOrThrow({ where: { apiClientId: ids.clientA, keyHash: new Uint8Array(idempotencyKeyDigest(key)) } });
      expect(stored).toMatchObject({ responseStatus: 201 });
      expect(stored.expiresAt.getTime() - stored.createdAt.getTime()).toBe(24 * 60 * 60_000);
      const row = JSON.stringify(stored);
      expect(row).not.toContain(key);
      expect(row).not.toContain(person.email);
      expect(row).not.toContain(person.name);
    });

    it("runs concurrent requests with one key exactly once", async () => {
      const event = await makeEvent(ids.orgA);
      const key = randomUUID();
      const body = { email: email("race"), name: "Race Example" };
      const results = await Promise.all(Array.from({ length: 6 }, () => register(event.id, body, { key })));
      expect(await prisma.rSVP.count({ where: { eventId: event.id } })).toBe(1);
      expect(results.every((result) => result.status === 201 || (result.status === 409 && result.json!.error.code === "IDEMPOTENCY_KEY_IN_USE"))).toBe(true);
      const created = results.filter((result) => result.status === 201);
      expect(created.length).toBeGreaterThanOrEqual(1);
      expect(new Set(created.map((result) => result.json!.data.id)).size).toBe(1);
    });

    it("forgets a key after 24 hours and takes over a first request abandoned for five minutes", async () => {
      const event = await makeEvent(ids.orgA);
      const key = randomUUID();
      const first = await register(event.id, { email: email("old"), name: "Old Request" }, { key });
      expect(first.status).toBe(201);
      const keyHash = new Uint8Array(idempotencyKeyDigest(key));
      await prisma.apiIdempotencyKey.updateMany({ where: { apiClientId: ids.clientA, keyHash }, data: { createdAt: new Date(Date.now() - 25 * 60 * 60_000), expiresAt: new Date(Date.now() - 60 * 60_000) } });
      const reusedLater = await register(event.id, { email: email("new"), name: "New Request" }, { key });
      expect(reusedLater.status).toBe(201);
      expect(reusedLater.json!.data.id).not.toBe(first.json!.data.id);

      // A first request that never finished (its process stopped): retries wait, then take over after five minutes.
      const stuckKey = randomUUID();
      const stuckBody = { email: email("stuck"), name: "Stuck Request" };
      const requestHash = new Uint8Array(writeRequestDigest("POST", `/api/v1/events/${event.id}/registrations`, stuckBody));
      await prisma.apiIdempotencyKey.create({ data: { apiClientId: ids.clientA, keyHash: new Uint8Array(idempotencyKeyDigest(stuckKey)), requestHash, createdAt: new Date(Date.now() - 60_000), expiresAt: new Date(Date.now() + 60 * 60_000) } });
      const waiting = await register(event.id, stuckBody, { key: stuckKey });
      expect(waiting).toMatchObject({ status: 409, json: { error: { code: "IDEMPOTENCY_KEY_IN_USE" } } });
      expect(waiting.headers.get("Retry-After")).toBe("1");
      await prisma.apiIdempotencyKey.updateMany({ where: { apiClientId: ids.clientA, keyHash: new Uint8Array(idempotencyKeyDigest(stuckKey)) }, data: { createdAt: new Date(Date.now() - 6 * 60_000) } });
      expect((await register(event.id, stuckBody, { key: stuckKey })).status).toBe(201);
    });

    it("releases the key after a busy refusal so the same key runs again", async () => {
      const key = randomUUID();
      const requestHash = writeRequestDigest("POST", "/api/v1/events/busy-example/registrations", { email: "busy@example.test" });
      let runs = 0;
      const busy = await runIdempotentWrite({ apiClientId: ids.clientA, key, requestHash }, async () => {
        runs += 1;
        return classifyCoreFailure({ ok: false, error: REGISTRATION_BUSY_MESSAGE }, "registration");
      });
      expect(busy.status).toBe(503);
      expect(((await busy.json()) as Body).error.code).toBe("BUSY");
      expect(await prisma.apiIdempotencyKey.count({ where: { apiClientId: ids.clientA, keyHash: new Uint8Array(idempotencyKeyDigest(key)) } })).toBe(0);
      const retried = await runIdempotentWrite({ apiClientId: ids.clientA, key, requestHash }, async () => {
        runs += 1;
        return { status: 201, body: { data: { ok: true } } };
      });
      expect(retried.status).toBe(201);
      expect(retried.headers.get("Idempotent-Replayed")).toBeNull();
      expect(runs).toBe(2);
    });

    it("checks the scope again before replaying", async () => {
      const event = await makeEvent(ids.orgA);
      const client = await apiClient("revoked", ids.orgA, ["registrations:write"]);
      const key = randomUUID();
      const body = { email: email("revoked"), name: "Revoked Example" };
      expect((await register(event.id, body, { key, token: tokens.revoked })).status).toBe(201);
      await prisma.apiClientScope.deleteMany({ where: { apiClientId: client } });
      expect((await register(event.id, body, { key, token: tokens.revoked })).status).toBe(403);
    });
  });

  describe("managing registrations (registrations:manage)", () => {
    it("approves, declines, promotes and cancels with the core's rules, audited as the client", async () => {
      const approval = await makeEvent(ids.orgA, { privacyType: EventPrivacyType.APPROVAL_REQUIRED, capacity: 1 });
      const asha = await register(approval.id, { email: email("approve"), name: "Asha Approve" });
      const ben = await register(approval.id, { email: email("reject"), name: "Ben Reject" });
      const ashaId = asha.json!.data.id as string;
      const benId = ben.json!.data.id as string;

      const approved = await onRegistration(approveRoute, "approve", approval.id, ashaId);
      expect(approved).toMatchObject({ status: 200, json: { data: { id: ashaId, status: RsvpStatus.CONFIRMED, notified: false } } });
      expectNoSecretsOrPeople(approved.text);
      expect(await onRegistration(approveRoute, "approve", approval.id, ashaId)).toMatchObject({ status: 409, json: { error: { code: "CONFLICT", message: "Only pending requests can be approved." } } });
      const declined = await onRegistration(rejectRoute, "reject", approval.id, benId, { notify: true });
      expect(declined).toMatchObject({ status: 200, json: { data: { id: benId, status: RsvpStatus.REJECTED, notified: true } } });
      expect(await prisma.auditEvent.count({ where: { targetId: { in: [ashaId, benId] }, actorApiClientId: ids.clientA, actorUserId: null } })).toBeGreaterThanOrEqual(4);

      const capped = await makeEvent(ids.orgA, { capacity: 1 });
      const first = (await register(capped.id, { email: email("seat"), name: "Seat Holder" })).json!.data.id as string;
      const waiting = (await register(capped.id, { email: email("wait"), name: "Waiting Guest" })).json!.data.id as string;
      expect(await onRegistration(promoteRoute, "promote", capped.id, waiting)).toMatchObject({ status: 409, json: { error: { code: "CONFLICT" } } });
      const cancelled = await onRegistration(cancelRoute, "cancel", capped.id, first);
      expect(cancelled).toMatchObject({ status: 200, json: { data: { id: first, cancelled: true, childrenCancelled: 0 } } });
      expect(await prisma.rSVP.count({ where: { id: first } })).toBe(0);
      expect(await prisma.auditEvent.findFirst({ where: { action: "RSVP_CANCELLED", targetId: first } })).toMatchObject({ actorApiClientId: ids.clientA });
      // The freed place may already have gone to the waitlist automatically; promote what is still waiting.
      const after = await prisma.rSVP.findUniqueOrThrow({ where: { id: waiting } });
      if (after.status === RsvpStatus.WAITLISTED) {
        expect(await onRegistration(promoteRoute, "promote", capped.id, waiting)).toMatchObject({ status: 200, json: { data: { status: RsvpStatus.CONFIRMED } } });
      } else {
        expect(after.status).toBe(RsvpStatus.CONFIRMED);
      }
      expect(await onRegistration(cancelRoute, "cancel", capped.id, first)).toMatchObject({ status: 404 });
    });

    it("refuses to cancel a sponsor staff pass, which the sponsor's staff list manages", async () => {
      const event = await makeEvent(ids.orgA);
      const sponsor = await prisma.eventSponsor.create({ data: { eventId: event.id, name: "Example Sponsor", staffPassLimit: 2 } });
      const staffEmail = email("staff");
      const pass = await prisma.rSVP.create({ data: { eventId: event.id, guestEmail: staffEmail, guestName: "Sam Staff", attendeeKey: `sponsor:${sponsor.id}:${staffEmail}`, status: RsvpStatus.CONFIRMED, sponsorId: sponsor.id } });
      const refused = await onRegistration(cancelRoute, "cancel", event.id, pass.id);
      expect(refused).toMatchObject({ status: 409, json: { error: { code: "CONFLICT" } } });
      expect(await prisma.rSVP.count({ where: { id: pass.id } })).toBe(1);
    });

    it("needs registrations:manage, not registrations:write", async () => {
      const event = await makeEvent(ids.orgA, { privacyType: EventPrivacyType.APPROVAL_REQUIRED });
      await apiClient("writeOnly", ids.orgA, ["registrations:write"]);
      const pending = (await register(event.id, { email: email("scope"), name: "Scope Guest" }, { token: tokens.writeOnly })).json!.data.id as string;
      expect(await onRegistration(approveRoute, "approve", event.id, pending, {}, { token: tokens.writeOnly })).toMatchObject({ status: 403, json: { error: { code: "INSUFFICIENT_SCOPE" } } });
      expect((await prisma.rSVP.findUniqueOrThrow({ where: { id: pending } })).status).toBe(RsvpStatus.PENDING_APPROVAL);
    });
  });

  describe("check-in (checkins:write)", () => {
    it("checks in and undoes, recorded with source api and the client, never returning the ticket", async () => {
      const event = await makeEvent(ids.orgA, { capacity: 1 });
      const person = { email: email("door"), name: "Dee Door" };
      const confirmed = (await register(event.id, person)).json!.data.id as string;
      const waiting = (await register(event.id, { email: email("door-wait"), name: "Wai Ting" })).json!.data.id as string;

      const checkedIn = await onRegistration(checkInRoute, "check-in", event.id, confirmed);
      expect(checkedIn).toMatchObject({ status: 200, json: { data: { registrationId: confirmed, alreadyCheckedIn: false, checkedInAt: expect.any(String), day: null } } });
      expect(Object.keys(checkedIn.json!.data).sort()).toEqual(["alreadyCheckedIn", "checkedInAt", "day", "registrationId"]);
      expectNoSecretsOrPeople(checkedIn.text, person);
      const log = await prisma.checkInEvent.findFirstOrThrow({ where: { rsvpId: confirmed, action: "CHECKED_IN" } });
      expect(log).toMatchObject({ source: "api", actorApiClientId: ids.clientA, actorUserId: null });
      expect(await prisma.auditEvent.count({ where: { action: "CHECK_IN_RECORDED", targetId: confirmed, actorApiClientId: ids.clientA } })).toBe(1);
      expect((await onRegistration(checkInRoute, "check-in", event.id, confirmed)).json!.data.alreadyCheckedIn).toBe(true);

      expect(await onRegistration(checkInRoute, "check-in", event.id, waiting)).toMatchObject({ status: 409, json: { error: { code: "NEEDS_FORCE" } } });
      expect((await onRegistration(checkInRoute, "check-in", event.id, waiting, { force: true })).status).toBe(200);

      const undone = await onRegistration(undoRoute, "undo-check-in", event.id, confirmed);
      expect(undone).toMatchObject({ status: 200, json: { data: { registrationId: confirmed, undone: true, walkInRemoved: false, day: null } } });
      expect(await prisma.checkInEvent.findFirst({ where: { rsvpId: confirmed, action: "CHECK_IN_UNDONE" } })).toMatchObject({ source: "api", actorApiClientId: ids.clientA });
      expect(await onRegistration(undoRoute, "undo-check-in", event.id, confirmed)).toMatchObject({ status: 409, json: { error: { code: "CONFLICT" } } });
      expect((await prisma.rSVP.findUniqueOrThrow({ where: { id: confirmed } })).checkedInAt).toBeNull();
    });
  });

  describe("events (events:write, events:publish)", () => {
    it("creates a draft, edits only what is sent, publishes in one step and then refuses edits", async () => {
      const created = await call(createEventRoute, "/api/v1/events", {}, { body: {
        title: "Repair café",
        description: "Bring something broken.\n\nWe <b>fix</b> it.",
        startDateTime: "2035-05-04T10:00",
        endDateTime: "2035-05-04T13:00",
        timezone: "Europe/Berlin",
        location: "Community hall",
        capacity: 40,
        tags: ["repair", "community"],
      } });
      expect(created).toMatchObject({ status: 201, json: { data: { title: "Repair café", status: "DRAFT", capacity: 40, tags: ["repair", "community"], startDateTime: "2035-05-04T08:00:00.000Z", eventGroup: null } } });
      const eventId = created.json!.data.id as string;
      const page = await prisma.eventPage.findUniqueOrThrow({ where: { eventId } });
      expect(page).toMatchObject({ isPublished: false });
      expect(page.aboutHtml).not.toContain("<b>");
      expect(await prisma.auditEvent.findFirst({ where: { action: "EVENT_CREATED", targetId: eventId } })).toMatchObject({ actorApiClientId: ids.clientA });

      expect((await call(createEventRoute, "/api/v1/events", {}, { body: { title: "Live", description: "D", startDateTime: "2035-05-04T10:00", endDateTime: "2035-05-04T11:00", timezone: "UTC", status: "PUBLISHED" } })).status).toBe(400);
      const past = await call(createEventRoute, "/api/v1/events", {}, { body: { title: "Past", description: "D", startDateTime: "2020-05-04T10:00", endDateTime: "2020-05-04T11:00", timezone: "UTC", location: "Somewhere" } });
      expect(past).toMatchObject({ status: 400, json: { error: { code: "INVALID_REQUEST", fieldErrors: { startDateTime: expect.any(Array) } } } });

      const patched = await call(updateEventRoute, `/api/v1/events/${eventId}`, { eventId }, { method: "PATCH", body: { capacity: null, location: "Library, room 2" } });
      expect(patched).toMatchObject({ status: 200, json: { data: { capacity: null, location: "Library, room 2", title: "Repair café", tags: ["repair", "community"], status: "DRAFT", startDateTime: "2035-05-04T08:00:00.000Z" } } });
      expect((await prisma.eventPage.findUniqueOrThrow({ where: { eventId } })).aboutHtml).toBe(page.aboutHtml);
      const described = await call(updateEventRoute, `/api/v1/events/${eventId}`, { eventId }, { method: "PATCH", body: { description: "New words." } });
      expect(described).toMatchObject({ status: 200, json: { data: { description: "New words." } } });

      // events:write alone cannot publish.
      expect(await call(publishRoute, `/api/v1/events/${eventId}/publish`, { eventId }, { token: tokens.eventsOnly })).toMatchObject({ status: 403 });
      const published = await call(publishRoute, `/api/v1/events/${eventId}/publish`, { eventId });
      expect(published).toMatchObject({ status: 200, json: { data: { id: eventId, status: "PUBLISHED" } } });
      expect(await prisma.eventPage.findUniqueOrThrow({ where: { eventId } })).toMatchObject({ isPublished: true });
      expect(webhooks.emit.mock.calls.map(([payload]) => (payload as { type: string }).type)).toContain("event.published");
      expect(await prisma.auditEvent.findFirst({ where: { action: "EVENT_PUBLISHED", targetId: eventId } })).toMatchObject({ actorApiClientId: ids.clientA });

      expect(await call(updateEventRoute, `/api/v1/events/${eventId}`, { eventId }, { method: "PATCH", body: { title: "Changed after publishing" } })).toMatchObject({ status: 409, json: { error: { code: "DRAFT_ONLY" } } });
      expect(await call(publishRoute, `/api/v1/events/${eventId}/publish`, { eventId }, { body: { notifyFollowers: true } })).toMatchObject({ status: 400 });
      expect((await prisma.event.findUniqueOrThrow({ where: { id: eventId } })).title).toBe("Repair café");
    });
  });
});
