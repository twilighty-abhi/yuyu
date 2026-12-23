import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { EventPrivacyType, EventStatus, MembershipRole, RegistrationFieldType } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/*
 * PostgreSQL refuses U+0000 in text and jsonb, even as a query parameter
 * (lib/nulCharacter.ts). Every surface that takes free text must answer a
 * NUL with a validation error (4xx / `ok: false`), never a thrown database
 * error, a 500 or an operational alert. Each case below sends one NUL through
 * the real Server Action or route handler against PostgreSQL.
 */

process.env.REDIS_URL = "";
process.env.NEXT_PUBLIC_BASE_URL = "https://yuyu.test";
process.env.TRUSTED_PROXY_IP_HEADER = "x-real-ip";

const identity = vi.hoisted(() => ({ id: "" }));
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id } } : null) }));
vi.mock("@/lib/actionRateLimit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/actionRateLimit")>()),
  isActionRateLimited: async () => false,
  isUserRateLimited: async () => false,
  isRegistrationRateLimited: async () => false,
  isPassManageLinkRateLimited: async () => false,
}));
vi.mock("@/lib/rateLimit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/rateLimit")>()),
  checkRateLimitById: async () => true,
  checkRegistrationRateLimit: async () => true,
  registrationRateLimit: async () => ({ ok: true }),
}));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "x-real-ip": `198.51.100.${Math.floor(Math.random() * 250)}` }), cookies: async () => ({ get: () => undefined }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
vi.mock("next/server", async (importOriginal) => ({ ...(await importOriginal<typeof import("next/server")>()), after: vi.fn() }));
vi.mock("@/lib/outboxWorker", () => ({ startOutboxWorker: vi.fn() }));

import { prisma } from "@/lib/db";
import { generateApiCredential } from "@/lib/api/v1/credentials";
import { withApiMonitoring } from "@/lib/apiMonitor";
import { mobileRoute } from "@/lib/mobile/route";
import { NUL_CHARACTER_MESSAGE } from "@/lib/nulCharacter";
import { isNulCharacterDatabaseError } from "@/lib/nulCharacterDatabase";
import { isInvalidTextInputNoise } from "@/lib/opsAlerts";
import { checkSlugAvailability, createOrganisation, updateOrganisation } from "@/app/actions/org";
import { createEvent, updateEvent, uploadEventCoverImage } from "@/app/actions/event";
import { uploadEventPageLogo, uploadOrganisationLogo } from "@/app/actions/media";
import { saveEventBroadcastDraft, sendEventBroadcast } from "@/app/actions/broadcasts";
import { joinCrew } from "@/app/actions/crew";
import { renameTeamAction } from "@/app/actions/teams";
import { saveSubmissionDraftAction } from "@/app/actions/submissions";
import { POST as rsvpPost } from "@/app/api/rsvp/route";
import { POST as feedbackPost } from "@/app/api/feedback/route";
import { POST as mobileLogin } from "@/app/api/mobile/v1/auth/login/route";
import { POST as mobileRsvp } from "@/app/api/mobile/v1/rsvp/route";
import { GET as mobileGuests, POST as mobileAddGuest } from "@/app/api/mobile/v1/orgs/[orgSlug]/events/[eventId]/guests/route";
import { GET as mobileLookup } from "@/app/api/mobile/v1/orgs/[orgSlug]/events/[eventId]/check-in/lookup/route";
import { POST as mobileBroadcast } from "@/app/api/mobile/v1/orgs/[orgSlug]/events/[eventId]/broadcasts/route";
import { GET as apiEvent } from "@/app/api/v1/events/[eventId]/route";
import { GET as apiParticipants } from "@/app/api/v1/events/[eventId]/participants/route";

const NUL = "\u0000";
const suffix = randomUUID().replaceAll("-", "").slice(0, 16);
const orgSlug = `nul-${suffix}`;
const eventSlug = `nul-event-${suffix}`;
const PASSWORD = "correct horse battery staple";
const ownerEmail = `nul-owner-${suffix}@example.test`;
const ids = { org: "", owner: "", event: "" };
let mobileToken = "";
let apiToken = "";

const ORIGIN = "https://yuyu.test";
const params = <T extends Record<string, string>>(value: T) => ({ params: Promise.resolve(value) });
const eventParams = () => params({ orgSlug, eventId: ids.event });

function jsonRequest(path: string, body: unknown, headers: Record<string, string> = {}, method = "POST") {
  return new Request(`${ORIGIN}${path}`, {
    method,
    headers: { "content-type": "application/json", origin: ORIGIN, "sec-fetch-site": "same-origin", ...headers },
    body: JSON.stringify(body),
  });
}
function getRequest(path: string, headers: Record<string, string> = {}) {
  return new Request(`${ORIGIN}${path}`, { headers });
}
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

type Outcome = Response | { ok: boolean; error?: string };

/** A refusal: a 4xx response or a failed ActionResult, never a throw or 5xx. */
async function expectRefused(run: () => Promise<Outcome>) {
  const outcome = await run();
  if (outcome instanceof Response) {
    expect(outcome.status, await outcome.clone().text()).toBeGreaterThanOrEqual(400);
    expect(outcome.status).toBeLessThan(500);
    return outcome;
  }
  expect(outcome.ok).toBe(false);
  return outcome;
}

/** A failed ActionResult whose field error is the shared NUL message. */
function expectNulFieldError(result: unknown, field: string) {
  expect(result).toMatchObject({ ok: false, fieldErrors: { [field]: [NUL_CHARACTER_MESSAGE] } });
}

async function asOwner<T>(run: () => Promise<T>) {
  identity.id = ids.owner;
  try {
    return await run();
  } finally {
    identity.id = "";
  }
}

const rsvpBody = (overrides: Record<string, unknown> = {}) => ({
  orgSlug,
  eventSlug,
  guestEmail: `nul-guest-${randomUUID().slice(0, 8)}@example.test`,
  name: "Nul Guest",
  answers: { note: "hello" },
  ...overrides,
});

const broadcastInput = (overrides: Record<string, unknown> = {}) => ({
  organisationSlug: orgSlug,
  eventId: ids.event,
  subject: "Doors open at six",
  body: "<p>See you there</p>",
  design: "minimal",
  statuses: ["CONFIRMED"],
  attendance: "ANY",
  ...overrides,
});

describe.sequential("NUL characters in free-text input", () => {
  beforeAll(async () => {
    const organisation = await prisma.organisation.create({ data: { name: "Nul org", slug: orgSlug } });
    ids.org = organisation.id;
    const owner = await prisma.user.create({
      data: {
        email: ownerEmail,
        name: "Nul Owner",
        emailVerified: new Date(),
        passwordHash: await bcrypt.hash(PASSWORD, 4),
        memberships: { create: { organisationId: organisation.id, role: MembershipRole.OWNER } },
      },
    });
    ids.owner = owner.id;
    const event = await prisma.event.create({
      data: {
        organisationId: organisation.id,
        title: "Nul event",
        slug: eventSlug,
        startDateTime: new Date("2035-01-01T10:00:00.000Z"),
        endDateTime: new Date("2035-01-01T12:00:00.000Z"),
        timezone: "UTC",
        status: EventStatus.PUBLISHED,
        privacyType: EventPrivacyType.PUBLIC,
        page: { create: { isPublished: true } },
        registrationForm: { create: { fields: { create: [{ key: "note", label: "Note", type: RegistrationFieldType.TEXTAREA }] } } },
      },
    });
    ids.event = event.id;

    const login = await mobileLogin(jsonRequest("/api/mobile/v1/auth/login", { email: ownerEmail, password: PASSWORD, deviceName: "Test phone", platform: "android" }), params({}));
    expect(login.status).toBe(200);
    mobileToken = ((await login.json()) as { data: { accessToken: string } }).data.accessToken;

    const client = await prisma.apiClient.create({
      data: { organisationId: organisation.id, name: "Nul client", scopes: { create: [{ scope: "events:read" }, { scope: "participants:read" }] } },
    });
    const credentialId = `cr${suffix}${"0".repeat(16)}`.slice(0, 34);
    const credential = generateApiCredential(credentialId);
    await prisma.apiCredential.create({ data: { id: credentialId, apiClientId: client.id, name: "Nul", secretHash: credential.secretHash } });
    apiToken = credential.token;
  });

  afterAll(async () => {
    // Nothing with a NUL may have been stored anywhere.
    await expect(prisma.organisation.count({ where: { slug: { startsWith: `nul-new-${suffix}` } } })).resolves.toBe(0);
    await prisma.organisation.deleteMany({ where: { id: ids.org } });
    await prisma.user.deleteMany({ where: { id: ids.owner } });
    await prisma.$disconnect();
  });

  describe("public registration and feedback (route handlers)", () => {
    it("refuses a NUL in a guest name", async () => {
      const response = await expectRefused(() => rsvpPost(jsonRequest("/api/rsvp", rsvpBody({ name: `Nul${NUL}Guest` }))));
      expect(response).toBeInstanceOf(Response);
    });

    it("refuses a NUL in a registration answer and in an answer key", async () => {
      await expectRefused(() => rsvpPost(jsonRequest("/api/rsvp", rsvpBody({ answers: { note: `line one${NUL}` } }))));
      await expectRefused(() => rsvpPost(jsonRequest("/api/rsvp", rsvpBody({ answers: { [`no${NUL}te`]: "x" } }))));
      await expect(prisma.rSVP.count({ where: { eventId: ids.event } })).resolves.toBe(0);
    });

    it("refuses a NUL in the event reference and in a team name", async () => {
      await expectRefused(() => rsvpPost(jsonRequest("/api/rsvp", rsvpBody({ eventSlug: `${eventSlug}${NUL}` }))));
      await expectRefused(() => rsvpPost(jsonRequest("/api/rsvp", rsvpBody({ team: { mode: "create", name: `Team${NUL}` } }))));
    });

    it("keeps newlines and tabs in multi-line answers", async () => {
      const response = await rsvpPost(jsonRequest("/api/rsvp", rsvpBody({ answers: { note: "line one\n\tline two" } })));
      expect(response.status).toBe(200);
      const answer = await prisma.rsvpAnswer.findFirstOrThrow({ where: { rsvp: { eventId: ids.event } } });
      expect(answer.valueText).toBe("line one\n\tline two");
    });

    it("refuses a NUL in feedback", async () => {
      await expectRefused(() => feedbackPost(jsonRequest("/api/feedback", { orgSlug, eventSlug: `${eventSlug}${NUL}`, answers: {} })));
      await expectRefused(() => feedbackPost(jsonRequest("/api/feedback", { orgSlug, eventSlug, answers: { rating: `5${NUL}` } })));
    });
  });

  describe("Server Actions", () => {
    it("refuses a NUL in organisation names and descriptions", async () => {
      expectNulFieldError(await asOwner(() => createOrganisation({ name: `Org${NUL}`, slug: `nul-new-${suffix}`, description: "", logoUrl: "" })), "name");
      await expectRefused(() => asOwner(() => createOrganisation({ name: "Org", slug: `nul-new-${suffix}`, description: `About${NUL}`, logoUrl: "" })));
      await expectRefused(() => asOwner(() => updateOrganisation({ organisationSlug: orgSlug, name: `Renamed${NUL}`, description: "", logoUrl: "" })));
      await expectRefused(() => asOwner(() => updateOrganisation({ organisationSlug: `${orgSlug}${NUL}`, name: "Renamed", description: "", logoUrl: "" })));
    });

    it("refuses a NUL in the organisation or event an image upload targets, and in a slug check", async () => {
      const upload = (fields: Record<string, string>) => {
        const form = new FormData();
        for (const [name, value] of Object.entries(fields)) form.set(name, value);
        form.set("file", new File([new Uint8Array([1, 2, 3])], "logo.png", { type: "image/png" }));
        return form;
      };
      expectNulFieldError(await asOwner(() => uploadOrganisationLogo(upload({ organisationSlug: `${orgSlug}${NUL}` }))), "organisationSlug");
      expectNulFieldError(await asOwner(() => uploadEventPageLogo(upload({ organisationSlug: orgSlug, eventId: `${ids.event}${NUL}` }))), "eventId");
      expectNulFieldError(await asOwner(() => uploadEventCoverImage(upload({ organisationSlug: `${orgSlug}${NUL}` }))), "organisationSlug");
      await expect(asOwner(() => checkSlugAvailability(`${orgSlug}${NUL}`))).resolves.toBe(false);
      await expect(asOwner(() => checkSlugAvailability(`nul-free-${suffix}`))).resolves.toBe(true);
    });

    it("refuses a NUL in event titles and descriptions", async () => {
      const base = {
        organisationSlug: orgSlug,
        title: "New event",
        slug: `nul-new-event-${suffix}`,
        description: "About the event",
        startDateTime: "2035-02-01T10:00",
        endDateTime: "2035-02-01T12:00",
        timezone: "UTC",
        location: "Hall",
        privacyType: "PUBLIC",
        status: "DRAFT",
      };
      expectNulFieldError(await asOwner(() => createEvent({ ...base, title: `New${NUL}event` })), "title");
      expectNulFieldError(await asOwner(() => createEvent({ ...base, description: `About${NUL}` })), "description");
      expectNulFieldError(await asOwner(() => updateEvent({ ...base, eventId: ids.event, slug: eventSlug, title: `Edited${NUL}` })), "title");
      await expect(prisma.event.count({ where: { slug: `nul-new-event-${suffix}` } })).resolves.toBe(0);
    });

    it("refuses a NUL in broadcast text and drafts", async () => {
      const draft = { organisationSlug: orgSlug, eventId: ids.event, subject: "", body: "", design: "minimal", statuses: [], attendance: "ANY", templateId: null };
      expectNulFieldError(await asOwner(() => saveEventBroadcastDraft({ ...draft, subject: `Doors${NUL}` })), "subject");
      expectNulFieldError(await asOwner(() => saveEventBroadcastDraft({ ...draft, body: `<p>Hi${NUL}</p>` })), "body");
      expectNulFieldError(await asOwner(() => sendEventBroadcast(broadcastInput({ subject: `Doors${NUL}` }))), "subject");
      expectNulFieldError(await asOwner(() => sendEventBroadcast(broadcastInput({ body: `<p>Hi${NUL}</p>` }))), "body");
      await expect(asOwner(() => saveEventBroadcastDraft({ ...draft, subject: "Doors\nopen" }))).resolves.toMatchObject({ ok: true });
    });

    it("refuses a NUL in crew sign-up, team and submission links", async () => {
      await expectRefused(() => joinCrew({ token: `crew${NUL}token`, member: { name: "Crew", email: "crew@example.test" } }));
      await expectRefused(() => joinCrew({ token: "crew-token", member: { name: `Crew${NUL}`, email: "crew@example.test" } }));
      const token = "a".repeat(42);
      await expectRefused(() => renameTeamAction({ manageToken: `${token}${NUL}` }, { name: "Team" }));
      await expectRefused(() => saveSubmissionDraftAction({ submissionToken: `${token}${NUL}` }, { title: "Project" }));
      await expectRefused(() => asOwner(() => saveSubmissionDraftAction({ eventId: `${ids.event}${NUL}` }, { title: "Project" })));
    });
  });

  describe("mobile API", () => {
    it("refuses a NUL at sign-in and in a mobile registration", async () => {
      const login = await expectRefused(() => mobileLogin(jsonRequest("/api/mobile/v1/auth/login", { email: `${ownerEmail}${NUL}`, password: PASSWORD }), params({})));
      expect((login as Response).status).toBe(400);
      await expectRefused(() => mobileRsvp(jsonRequest("/api/mobile/v1/rsvp", rsvpBody({ answers: { note: `x${NUL}` } })), params({})));
      await expectRefused(() => mobileRsvp(jsonRequest("/api/mobile/v1/rsvp", rsvpBody({ eventSlug: `${eventSlug}${NUL}` })), params({})));
    });

    it("refuses a NUL in a guest added by an organiser", async () => {
      const path = `/api/mobile/v1/orgs/${orgSlug}/events/${ids.event}/guests`;
      const named = await expectRefused(() => mobileAddGuest(jsonRequest(path, { name: `Guest${NUL}`, email: "added@example.test" }, bearer(mobileToken)), eventParams()));
      await expect((named as Response).json()).resolves.toMatchObject({ ok: false, error: { code: "INVALID_REQUEST" } });
      await expectRefused(() => mobileAddGuest(jsonRequest(path, { name: "Guest", email: "added@example.test", answers: { note: `x${NUL}` } }, bearer(mobileToken)), eventParams()));
    });

    it("refuses a NUL in guest search and check-in lookup", async () => {
      const base = `/api/mobile/v1/orgs/${orgSlug}/events/${ids.event}`;
      await expectRefused(() => mobileGuests(getRequest(`${base}/guests?q=ab%00cd`, bearer(mobileToken)), eventParams()));
      await expectRefused(() => mobileLookup(getRequest(`${base}/check-in/lookup?q=ab%00cd`, bearer(mobileToken)), eventParams()));
    });

    it("refuses a NUL in a broadcast from the app", async () => {
      const path = `/api/mobile/v1/orgs/${orgSlug}/events/${ids.event}/broadcasts`;
      const body = { statuses: ["CONFIRMED"], subject: `Doors${NUL}`, body: "<p>Hi</p>" };
      await expectRefused(() => mobileBroadcast(jsonRequest(path, body, bearer(mobileToken)), eventParams()));
      await expect(prisma.eventBroadcast.count({ where: { eventId: ids.event } })).resolves.toBe(0);
    });
  });

  describe("machine API", () => {
    it("refuses a NUL in an event id or cursor", async () => {
      const event = await expectRefused(() => apiEvent(getRequest(`/api/v1/events/x%00y`, bearer(apiToken)), params({ eventId: `x${NUL}y` })));
      await expect((event as Response).json()).resolves.toMatchObject({ error: { code: "INVALID_REQUEST" } });
      await expectRefused(() => apiParticipants(getRequest(`/api/v1/events/x%00y/participants`, bearer(apiToken)), params({ eventId: `x${NUL}y` })));
      await expectRefused(() => apiParticipants(getRequest(`/api/v1/events/${ids.event}/participants?cursor=a%00b`, bearer(apiToken)), params({ eventId: ids.event })));
    });
  });

  describe("database safety net", () => {
    const unvalidatedLookup = () => prisma.organisation.findUnique({ where: { slug: `${orgSlug}${NUL}` } });

    it("recognises PostgreSQL's refusal of a NUL, from model and raw queries", async () => {
      const modelError = await unvalidatedLookup().then(() => null, (error: unknown) => error);
      const rawError = await prisma.$queryRaw`select ${`a${NUL}b`}::text`.then(() => null, (error: unknown) => error);
      const jsonError = await prisma.$queryRaw`select ${JSON.stringify({ a: NUL })}::jsonb`.then(() => null, (error: unknown) => error);
      for (const error of [modelError, rawError, jsonError]) {
        expect(error).not.toBeNull();
        expect(isNulCharacterDatabaseError(error)).toBe(true);
        expect(isInvalidTextInputNoise([error])).toBe(true);
      }
      expect(isNulCharacterDatabaseError(new Error("connection reset"))).toBe(false);
    });

    it("answers 400, not 500, when an unvalidated value reaches a query in a route handler", async () => {
      const route = withApiMonitoring("GET /test/nul", async () => {
        await unvalidatedLookup();
        return new Response("unreachable");
      });
      const response = await route(getRequest("/test/nul"));
      expect(response.status).toBe(400);

      const machine = withApiMonitoring("GET /api/v1/test/nul", async () => {
        await unvalidatedLookup();
        return new Response("unreachable");
      });
      const machineResponse = await machine(getRequest("/api/v1/test/nul"));
      expect(machineResponse.status).toBe(400);
      await expect(machineResponse.json()).resolves.toEqual({ error: { code: "INVALID_REQUEST", message: "The request is invalid." } });

      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        const mobile = mobileRoute("GET /api/mobile/v1/test/nul", async () => {
          await unvalidatedLookup();
          return new Response("unreachable");
        });
        const mobileResponse = await mobile(getRequest("/api/mobile/v1/test/nul"), params({}));
        expect(mobileResponse.status).toBe(400);
        await expect(mobileResponse.json()).resolves.toMatchObject({ ok: false, error: { code: "INVALID_REQUEST" } });
        // No "[mobile-api] ... failed" line, which the ops alert forwarding would pick up.
        expect(errors).not.toHaveBeenCalled();
      } finally {
        errors.mockRestore();
      }
    });
  });
});
