import { randomUUID } from "node:crypto";
import { ContentVisibility, EventStatus, PrismaClient, RsvpStatus } from "@prisma/client";
import { expect, test } from "@playwright/test";
import { generateApiCredential } from "@/lib/api/v1/credentialSecret";

// Bearer credentials must never be captured in Playwright trace artifacts.
test.use({ trace: "off" });
test.describe.configure({ mode: "serial" });

const prisma = new PrismaClient();
const suffix = randomUUID().replace(/-/g, "");
let organisationAId: string;
let organisationBId: string;
let eventAId: string;
let eventASecondId: string;
let eventBId: string;
let fullCredential: string;
let rotationCredential: string;
let eventsOnlyCredential: string;
let participantsOnlyCredential: string;
let primaryCredentialId: string;
let readsCredential: string;
let seriesAId: string;
let seriesBId: string;

function bearer(token: string) {
  return { Authorization: `Bearer ${token}` };
}

test.beforeAll(async () => {
  const [organisationA, organisationB] = await Promise.all([
    prisma.organisation.create({ data: { name: "API HTTP tenant A", slug: `api-http-a-${suffix}` } }),
    prisma.organisation.create({ data: { name: "API HTTP tenant B", slug: `api-http-b-${suffix}` } }),
  ]);
  organisationAId = organisationA.id;
  organisationBId = organisationB.id;

  const [eventA, eventASecond, eventB] = await Promise.all([
    prisma.event.create({ data: { organisationId: organisationAId, title: "API HTTP event A", slug: `api-http-event-a-${suffix}`, startDateTime: new Date("2030-01-01T10:00:00.000Z"), endDateTime: new Date("2030-01-01T11:00:00.000Z"), timezone: "UTC", status: EventStatus.PUBLISHED } }),
    prisma.event.create({ data: { organisationId: organisationAId, title: "API HTTP event A second", slug: `api-http-event-a-second-${suffix}`, startDateTime: new Date("2030-01-02T10:00:00.000Z"), endDateTime: new Date("2030-01-02T11:00:00.000Z"), timezone: "UTC", status: EventStatus.HIDDEN } }),
    prisma.event.create({ data: { organisationId: organisationBId, title: "API HTTP event B", slug: `api-http-event-b-${suffix}`, startDateTime: new Date("2030-01-03T10:00:00.000Z"), endDateTime: new Date("2030-01-03T11:00:00.000Z"), timezone: "UTC", status: EventStatus.PUBLISHED } }),
  ]);
  eventAId = eventA.id;
  eventASecondId = eventASecond.id;
  eventBId = eventB.id;

  await prisma.rSVP.createMany({ data: [
    { eventId: eventAId, attendeeKey: `api-http-confirmed-${suffix}`, guestEmail: `api-http-confirmed-${suffix}@example.test`, guestName: "Confirmed API participant", status: RsvpStatus.CONFIRMED, checkedInAt: new Date("2030-01-01T10:15:00.000Z") },
    { eventId: eventAId, attendeeKey: `api-http-not-checked-in-${suffix}`, guestEmail: `api-http-not-checked-in-${suffix}@example.test`, guestName: "Not checked-in API participant", status: RsvpStatus.CONFIRMED },
    { eventId: eventAId, attendeeKey: `api-http-waitlisted-${suffix}`, guestEmail: `api-http-waitlisted-${suffix}@example.test`, guestName: "Waitlisted API participant", status: RsvpStatus.WAITLISTED },
  ] });

  const fullClient = await prisma.apiClient.create({
    data: {
      organisationId: organisationAId,
      name: "API HTTP full client",
      scopes: { create: [{ scope: "events:read" }, { scope: "participants:read" }, { scope: "participants:attendance:read" }] },
    },
  });
  const eventsOnlyClient = await prisma.apiClient.create({
    data: {
      organisationId: organisationAId,
      name: "API HTTP events-only client",
      scopes: { create: { scope: "events:read" } },
    },
  });
  const participantsOnlyClient = await prisma.apiClient.create({
    data: {
      organisationId: organisationAId,
      name: "API HTTP participants-only client",
      scopes: { create: { scope: "participants:read" } },
    },
  });

  // One random stem with fixed, distinct endings (a random ending could equal "02", "03" or "04").
  primaryCredentialId = `cr${suffix.slice(0, 30)}01`;
  const rotationCredentialId = `cr${suffix.slice(0, 30)}02`;
  const eventsOnlyCredentialId = `cr${suffix.slice(0, 30)}03`;
  const participantsOnlyCredentialId = `cr${suffix.slice(0, 30)}04`;
  const primary = generateApiCredential(primaryCredentialId);
  const rotation = generateApiCredential(rotationCredentialId);
  const eventsOnly = generateApiCredential(eventsOnlyCredentialId);
  const participantsOnly = generateApiCredential(participantsOnlyCredentialId);
  fullCredential = primary.token;
  rotationCredential = rotation.token;
  eventsOnlyCredential = eventsOnly.token;
  participantsOnlyCredential = participantsOnly.token;

  await prisma.apiCredential.createMany({ data: [
    { id: primaryCredentialId, apiClientId: fullClient.id, name: "Primary", secretHash: primary.secretHash },
    { id: rotationCredentialId, apiClientId: fullClient.id, name: "Rotation", secretHash: rotation.secretHash },
    { id: eventsOnlyCredentialId, apiClientId: eventsOnlyClient.id, name: "Primary", secretHash: eventsOnly.secretHash },
    { id: participantsOnlyCredentialId, apiClientId: participantsOnlyClient.id, name: "Primary", secretHash: participantsOnly.secretHash },
  ] });

  // Reads without personal data (series, programme, teams, feedback).
  const [seriesA, seriesB] = await Promise.all([
    prisma.eventSeries.create({ data: { organisationId: organisationAId, title: "API HTTP series", slug: `api-http-series-${suffix}`, recurrenceRule: "RRULE:FREQ=WEEKLY;COUNT=2", timezone: "UTC", status: EventStatus.PUBLISHED, instances: { create: [
      { startDateTime: new Date("2030-01-05T10:00:00.000Z"), endDateTime: new Date("2030-01-05T11:00:00.000Z") },
      { startDateTime: new Date("2030-01-12T10:00:00.000Z"), endDateTime: new Date("2030-01-12T11:00:00.000Z") },
    ] } } }),
    prisma.eventSeries.create({ data: { organisationId: organisationBId, title: "API HTTP other series", slug: `api-http-series-b-${suffix}`, recurrenceRule: "RRULE:FREQ=WEEKLY;COUNT=1", timezone: "UTC" } }),
  ]);
  seriesAId = seriesA.id;
  seriesBId = seriesB.id;
  const track = await prisma.eventScheduleTrack.create({ data: { eventId: eventAId, name: "Main hall" } });
  await prisma.eventSession.createMany({ data: [
    { eventId: eventAId, trackId: track.id, title: "API HTTP published session", slug: "published", startDateTime: new Date("2030-01-01T10:00:00.000Z"), endDateTime: new Date("2030-01-01T10:30:00.000Z"), visibility: ContentVisibility.PUBLISHED },
    { eventId: eventAId, trackId: track.id, title: "API HTTP draft session", slug: "draft", startDateTime: new Date("2030-01-01T10:30:00.000Z"), endDateTime: new Date("2030-01-01T11:00:00.000Z"), visibility: ContentVisibility.DRAFT },
  ] });
  await prisma.eventSpeaker.createMany({ data: [
    { eventId: eventAId, name: "API HTTP published speaker", slug: "published", visibility: ContentVisibility.PUBLISHED },
    { eventId: eventAId, name: "API HTTP draft speaker", slug: "draft", visibility: ContentVisibility.DRAFT },
  ] });
  const form = await prisma.eventFeedbackForm.create({ data: { eventId: eventAId, isOpen: true } });
  const comment = await prisma.eventFeedbackField.create({ data: { formId: form.id, key: "comments", label: "Comments", type: "TEXTAREA" } });
  await prisma.eventFeedbackResponse.create({ data: { formId: form.id, answers: { create: { fieldId: comment.id, fieldKey: "comments", fieldLabel: "Comments", fieldType: "TEXTAREA", valueText: `API HTTP written answer ${suffix}` } } } });

  const readsClient = await prisma.apiClient.create({
    data: {
      organisationId: organisationAId,
      name: "API HTTP reads client",
      scopes: { create: [{ scope: "series:read" }, { scope: "programme:read" }, { scope: "teams:read" }, { scope: "feedback:read" }] },
    },
  });
  const readsCredentialId = `cr${suffix.slice(0, 30)}05`;
  const reads = generateApiCredential(readsCredentialId);
  readsCredential = reads.token;
  await prisma.apiCredential.create({ data: { id: readsCredentialId, apiClientId: readsClient.id, name: "Primary", secretHash: reads.secretHash } });
});

test.afterAll(async () => {
  if (organisationAId) await prisma.organisation.delete({ where: { id: organisationAId } });
  if (organisationBId) await prisma.organisation.delete({ where: { id: organisationBId } });
  await prisma.$disconnect();
});

test("rejects missing credentials without accepting browser authentication", async ({ request }) => {
  const response = await request.get("/api/v1/events", { headers: { Cookie: "yuyu.session-token.v2=not-a-machine-credential" } });
  expect(response.status()).toBe(401);
  expect(response.headers()["cache-control"]).toBe("no-store");
  await expect(response.json()).resolves.toEqual({ error: { code: "INVALID_CREDENTIAL", message: "A valid API credential is required." } });
});

test("lists only the authenticated tenant's events with bounded cursor pagination", async ({ request }) => {
  const first = await request.get("/api/v1/events?limit=1", { headers: bearer(fullCredential) });
  expect(first.status()).toBe(200);
  expect(first.headers()["cache-control"]).toBe("no-store");
  const firstBody = await first.json();
  expect(firstBody.data).toHaveLength(1);
  expect(firstBody.data[0]).toEqual(expect.objectContaining({ id: expect.any(String), title: expect.any(String), timezone: "UTC" }));
  expect(firstBody.data.some((event: { id: string }) => event.id === eventBId)).toBe(false);
  expect(firstBody.pagination.nextCursor).toEqual(expect.any(String));

  const second = await request.get(`/api/v1/events?limit=1&cursor=${encodeURIComponent(firstBody.pagination.nextCursor)}`, { headers: bearer(fullCredential) });
  expect(second.status()).toBe(200);
  const secondBody = await second.json();
  expect(secondBody.data).toHaveLength(1);
  expect(new Set([firstBody.data[0].id, secondBody.data[0].id])).toEqual(new Set([eventAId, eventASecondId]));
});

test("returns an event contract without accepting caller-selected tenants", async ({ request }) => {
  const response = await request.get(`/api/v1/events/${eventAId}`, { headers: bearer(fullCredential) });
  expect(response.status()).toBe(200);
  const body = await response.json();
  expect(body).toEqual({ data: expect.objectContaining({ id: eventAId, title: "API HTTP event A" }) });
  expect(body.data).not.toHaveProperty("organisationId");

  const suppliedOrganisation = await request.get(`/api/v1/events/${eventAId}?organisationId=${organisationBId}`, { headers: bearer(fullCredential) });
  expect(suppliedOrganisation.status()).toBe(400);
  await expect(suppliedOrganisation.json()).resolves.toMatchObject({ error: { code: "INVALID_REQUEST" } });

  const crossTenant = await request.get(`/api/v1/events/${eventBId}`, { headers: bearer(fullCredential) });
  expect(crossTenant.status()).toBe(404);
  await expect(crossTenant.json()).resolves.toMatchObject({ error: { code: "RESOURCE_NOT_FOUND" } });
});

test("returns only confirmed participants and excludes private fields", async ({ request }) => {
  const response = await request.get(`/api/v1/events/${eventAId}/participants`, { headers: bearer(fullCredential) });
  expect(response.status()).toBe(200);
  const body = await response.json();
  expect(body.data).toEqual(expect.arrayContaining([
    { id: expect.any(String), displayName: "Confirmed API participant", registeredAt: expect.any(String) },
    { id: expect.any(String), displayName: "Not checked-in API participant", registeredAt: expect.any(String) },
  ]));
  const serialized = JSON.stringify(body);
  expect(serialized).not.toContain("api-http-confirmed-");
  expect(serialized).not.toContain("checkInToken");
  expect(serialized).not.toContain("attendeeKey");
  expect(serialized).not.toContain("guestEmail");
  expect(serialized).not.toContain("checkedInAt");
});

test("filters attendance without exposing timestamps and protects timestamp access", async ({ request }) => {
  const filtered = await request.get(`/api/v1/events/${eventAId}/participants?attendance=checked_in`, { headers: bearer(fullCredential) });
  expect(filtered.status()).toBe(200);
  const filteredBody = await filtered.json();
  expect(filteredBody).toMatchObject({ data: [{ displayName: "Confirmed API participant" }] });
  expect(JSON.stringify(filteredBody)).not.toContain("checkedInAt");

  const attendance = await request.get(`/api/v1/events/${eventAId}/participants?attendance=not_checked_in&include=attendance`, { headers: bearer(fullCredential) });
  expect(attendance.status()).toBe(200);
  await expect(attendance.json()).resolves.toMatchObject({ data: [{ displayName: "Not checked-in API participant", checkedInAt: null }] });

  const denied = await request.get(`/api/v1/events/${eventAId}/participants?include=attendance`, { headers: bearer(participantsOnlyCredential) });
  expect(denied.status()).toBe(403);
  await expect(denied.json()).resolves.toMatchObject({ error: { code: "INSUFFICIENT_SCOPE" } });

  const deniedFilter = await request.get(`/api/v1/events/${eventAId}/participants?attendance=checked_in`, { headers: bearer(participantsOnlyCredential) });
  expect(deniedFilter.status()).toBe(403);
  await expect(deniedFilter.json()).resolves.toMatchObject({ error: { code: "INSUFFICIENT_SCOPE" } });
});

test("enforces the participant scope", async ({ request }) => {
  const response = await request.get(`/api/v1/events/${eventAId}/participants`, { headers: bearer(eventsOnlyCredential) });
  expect(response.status()).toBe(403);
  await expect(response.json()).resolves.toMatchObject({ error: { code: "INSUFFICIENT_SCOPE" } });
});

test("supports rotation and independently rejects a revoked credential", async ({ request }) => {
  expect((await request.get(`/api/v1/events/${eventAId}`, { headers: bearer(rotationCredential) })).status()).toBe(200);
  await prisma.apiCredential.update({ where: { id: primaryCredentialId }, data: { revokedAt: new Date() } });
  expect((await request.get(`/api/v1/events/${eventAId}`, { headers: bearer(fullCredential) })).status()).toBe(401);
  expect((await request.get(`/api/v1/events/${eventAId}`, { headers: bearer(rotationCredential) })).status()).toBe(200);
});

test("reports the registration mode and event group on events", async ({ request }) => {
  const response = await request.get(`/api/v1/events/${eventAId}`, { headers: bearer(eventsOnlyCredential) });
  expect(response.status()).toBe(200);
  await expect(response.json()).resolves.toMatchObject({ data: { registrationMode: "INDIVIDUAL", eventGroup: null } });
});

test("reads series, programme, teams and feedback behind their own scopes", async ({ request }) => {
  const series = await request.get("/api/v1/series", { headers: bearer(readsCredential) });
  expect(series.status()).toBe(200);
  expect(series.headers()["cache-control"]).toBe("no-store");
  const seriesBody = await series.json();
  expect(seriesBody.data.map((item: { id: string }) => item.id)).toEqual([seriesAId]);

  const dates = await request.get(`/api/v1/series/${seriesAId}/dates?limit=1`, { headers: bearer(readsCredential) });
  expect(dates.status()).toBe(200);
  const datesBody = await dates.json();
  expect(datesBody.data).toEqual([{ id: expect.any(String), startDateTime: "2030-01-05T10:00:00.000Z", endDateTime: "2030-01-05T11:00:00.000Z" }]);
  expect(datesBody.pagination.nextCursor).toEqual(expect.any(String));

  const sessions = await request.get(`/api/v1/events/${eventAId}/sessions`, { headers: bearer(readsCredential) });
  expect(sessions.status()).toBe(200);
  const sessionsText = await sessions.text();
  expect(sessionsText).toContain("API HTTP published session");
  expect(sessionsText).not.toContain("API HTTP draft session");

  const speakers = await request.get(`/api/v1/events/${eventAId}/speakers`, { headers: bearer(readsCredential) });
  expect(speakers.status()).toBe(200);
  const speakersText = await speakers.text();
  expect(speakersText).toContain("API HTTP published speaker");
  expect(speakersText).not.toContain("API HTTP draft speaker");

  const teams = await request.get(`/api/v1/events/${eventAId}/teams`, { headers: bearer(readsCredential) });
  expect(teams.status()).toBe(200);
  await expect(teams.json()).resolves.toEqual({ data: [], pagination: { nextCursor: null } });

  const feedback = await request.get(`/api/v1/events/${eventAId}/feedback`, { headers: bearer(readsCredential) });
  expect(feedback.status()).toBe(200);
  const feedbackText = await feedback.text();
  expect(JSON.parse(feedbackText)).toMatchObject({ data: { hasForm: true, responseCount: 1, questions: [{ key: "comments", answered: 1, choices: null, numeric: null }] } });
  expect(feedbackText).not.toContain("API HTTP written answer");
});

test("refuses the new reads without their scope and hides other tenants", async ({ request }) => {
  for (const path of ["/api/v1/series", `/api/v1/series/${seriesAId}/dates`, `/api/v1/events/${eventAId}/sessions`, `/api/v1/events/${eventAId}/speakers`, `/api/v1/events/${eventAId}/teams`, `/api/v1/events/${eventAId}/feedback`]) {
    const response = await request.get(path, { headers: bearer(eventsOnlyCredential) });
    expect(response.status(), path).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "INSUFFICIENT_SCOPE" } });
  }
  // A read-scoped client without events:read still cannot read events.
  expect((await request.get(`/api/v1/events/${eventAId}`, { headers: bearer(readsCredential) })).status()).toBe(403);

  for (const path of [`/api/v1/series/${seriesBId}`, `/api/v1/series/${seriesBId}/dates`, `/api/v1/events/${eventBId}/sessions`, `/api/v1/events/${eventBId}/speakers`, `/api/v1/events/${eventBId}/teams`, `/api/v1/events/${eventBId}/feedback`]) {
    const response = await request.get(path, { headers: bearer(readsCredential) });
    expect(response.status(), path).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: { code: "RESOURCE_NOT_FOUND", message: "The requested resource was not found." } });
  }
});
