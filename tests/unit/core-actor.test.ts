import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({
  checkRateLimitById: vi.fn(async () => true),
  recordRateLimitHit: vi.fn(async (): Promise<{ count: number; max: number } | null> => ({ count: 1, max: 200 })),
  releaseRateLimitHit: vi.fn(async () => {}),
  isActionRateLimited: vi.fn(async () => false),
  isUserRateLimited: vi.fn(async () => false),
  findUnique: vi.fn(async () => null),
  findFirst: vi.fn(async () => null),
}));
vi.mock("@/lib/rateLimit", () => ({
  checkRateLimitById: mocks.checkRateLimitById,
  recordRateLimitHit: mocks.recordRateLimitHit,
  releaseRateLimitHit: mocks.releaseRateLimitHit,
}));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: mocks.isActionRateLimited, isUserRateLimited: mocks.isUserRateLimited }));
vi.mock("@/lib/db", () => ({ prisma: { organisation: { findUnique: mocks.findUnique, findFirst: mocks.findFirst } } }));

import {
  actorAuditFields,
  actorMayAct,
  actorUserIdOf,
  apiClientActor,
  forSignedInUser,
  isActorRateLimited,
  missingScope,
  reserveActorNotification,
  resolveActorOrganisation,
  userActor,
} from "@/lib/core/actor";
import { apiClientRateLimitKey } from "@/lib/api/v1/clientKey";
import { API_SCOPES, API_WRITE_SCOPES, apiScopeSchema } from "@/lib/api/v1/scopes";

const client = apiClientActor({ apiClientId: "client_1", organisationId: "org_1", scopes: new Set(["registrations:manage"]) });

beforeEach(() => {
  vi.clearAllMocks();
});

describe("core actor", () => {
  it("audits exactly one actor column", () => {
    expect(actorAuditFields(userActor("user_1"))).toEqual({ actorUserId: "user_1", actorApiClientId: null });
    expect(actorAuditFields(client)).toEqual({ actorUserId: null, actorApiClientId: "client_1" });
    expect(actorUserIdOf(userActor("user_1"))).toBe("user_1");
    expect(actorUserIdOf(client)).toBeNull();
  });

  it("copies the scopes, so a later change to the request context cannot widen them", () => {
    const scopes = new Set(["checkins:write"]);
    const actor = apiClientActor({ apiClientId: "c", organisationId: "o", scopes });
    scopes.add("events:publish");
    expect(actor.scopes.has("events:publish")).toBe(false);
  });

  it("refuses an API client without the scope, and never refuses a user on scope", () => {
    expect(missingScope(client, "registrations:manage")).toBeNull();
    expect(missingScope(client, "events:publish")).toMatchObject({ ok: false, code: "INSUFFICIENT_SCOPE" });
    expect(missingScope(userActor("user_1"), "events:publish")).toBeNull();
  });

  it("keeps the signed-in refusal of the user wrappers", async () => {
    const run = vi.fn(async () => ({ ok: true as const }));
    expect(await forSignedInUser(null, run)).toEqual({ ok: false, error: "You must be signed in." });
    expect(run).not.toHaveBeenCalled();
    expect(await forSignedInUser("user_1", run)).toEqual({ ok: true });
    expect(run).toHaveBeenCalledWith({ kind: "user", userId: "user_1" });
  });

  it("authorises a user through the mutation's own check and an API client through organisation and scope", async () => {
    const userCheck = vi.fn(async () => true);
    expect(await actorMayAct(userActor("user_1"), "org_1", "registrations:manage", userCheck)).toBe(true);
    expect(userCheck).toHaveBeenCalledWith("user_1");
    const never = vi.fn(async () => true);
    expect(await actorMayAct(client, "org_1", "registrations:manage", never)).toBe(true);
    expect(await actorMayAct(client, "org_2", "registrations:manage", never)).toBe(false);
    expect(await actorMayAct(client, "org_1", "registrations:write", never)).toBe(false);
    expect(never).not.toHaveBeenCalled();
  });

  it("looks an API client's organisation up inside its own tenant only", async () => {
    await resolveActorOrganisation(client, "some-slug");
    expect(mocks.findFirst).toHaveBeenCalledWith({ where: { slug: "some-slug", id: "org_1" } });
    expect(mocks.findUnique).not.toHaveBeenCalled();
    await resolveActorOrganisation(userActor("user_1"), "some-slug");
    expect(mocks.findUnique).toHaveBeenCalledWith({ where: { slug: "some-slug" } });
  });

  it("rate limits a user as before and an API client per client, without an address key", async () => {
    await isActorRateLimited(userActor("user_1"), "rsvp");
    expect(mocks.isActionRateLimited).toHaveBeenCalledWith("rsvp", "user_1");
    await isActorRateLimited(userActor("user_1"), "checkinUser", "user");
    expect(mocks.isUserRateLimited).toHaveBeenCalledWith("checkinUser", "user_1");

    mocks.checkRateLimitById.mockResolvedValueOnce(false);
    expect(await isActorRateLimited(client, "rsvp")).toBe(true);
    expect(mocks.checkRateLimitById).toHaveBeenCalledWith("apiMutation", apiClientRateLimitKey("client_1"));
    expect(apiClientRateLimitKey("client_1")).toMatch(/^api-client:[a-f0-9]{32}$/);
    expect(apiClientRateLimitKey("client_1")).not.toContain("client_1");
  });

  it("always emails for a user and never reserves the API allowance", async () => {
    const decision = await reserveActorNotification(userActor("user_1"), { notify: false });
    expect(decision).toMatchObject({ ok: true, notify: true });
    expect(mocks.recordRateLimitHit).not.toHaveBeenCalled();
  });

  it("keeps API-client emails off unless asked for", async () => {
    expect(await reserveActorNotification(client)).toMatchObject({ ok: true, notify: false });
    expect(await reserveActorNotification(client, { notify: false })).toMatchObject({ ok: true, notify: false });
    expect(mocks.recordRateLimitHit).not.toHaveBeenCalled();
  });

  it("reserves one email from the daily cap before the change and gives it back once on release", async () => {
    const decision = await reserveActorNotification(client, { notify: true });
    expect(decision).toMatchObject({ ok: true, notify: true });
    expect(mocks.recordRateLimitHit).toHaveBeenCalledWith("apiConfirmationEmail", apiClientRateLimitKey("client_1"));
    if (!decision.ok) throw new Error("expected a reservation");
    await decision.release();
    await decision.release();
    expect(mocks.releaseRateLimitHit).toHaveBeenCalledTimes(1);
    expect(mocks.releaseRateLimitHit).toHaveBeenCalledWith("apiConfirmationEmail", apiClientRateLimitKey("client_1"));
  });

  it("refuses over the cap (or without a counter) and gives back the overshoot", async () => {
    mocks.recordRateLimitHit.mockResolvedValueOnce({ count: 201, max: 200 });
    expect(await reserveActorNotification(client, { notify: true })).toMatchObject({ ok: false, code: "CONFIRMATION_EMAIL_LIMIT" });
    expect(mocks.releaseRateLimitHit).toHaveBeenCalledTimes(1);

    mocks.recordRateLimitHit.mockResolvedValueOnce(null);
    expect(await reserveActorNotification(client, { notify: true })).toMatchObject({ ok: false, code: "CONFIRMATION_EMAIL_LIMIT" });
    expect(mocks.releaseRateLimitHit).toHaveBeenCalledTimes(1);
  });
});

describe("machine API write scopes", () => {
  it("can be granted now that their routes have shipped, and come after the read scopes", () => {
    for (const scope of API_WRITE_SCOPES) {
      expect(API_SCOPES as readonly string[]).toContain(scope);
      expect(apiScopeSchema.safeParse(scope).success).toBe(true);
    }
    expect(API_SCOPES.slice(-API_WRITE_SCOPES.length)).toEqual([...API_WRITE_SCOPES]);
  });
});

describe("API client actor migration", () => {
  const sql = fs.readFileSync(path.join(process.cwd(), "prisma/migrations/20270208040000_api_client_actor/migration.sql"), "utf8");

  it("is additive and keeps the door log when a client is deleted", () => {
    expect(sql).not.toMatch(/\bDROP\s+(TABLE|COLUMN)\b/i);
    expect(sql).not.toMatch(/\bUPDATE\s+"/i);
    expect(sql).toContain(`ADD COLUMN "actorApiClientId" TEXT;`);
    expect(sql).toMatch(/REFERENCES "ApiClient"\("id"\) ON DELETE SET NULL/);
    expect(sql).toContain(`CREATE INDEX IF NOT EXISTS "CheckInEvent_actorApiClientId_idx"`);
  });

  it("adds 'api' to both known-source CHECKs and ties the client to it", () => {
    expect(sql).toContain(`CHECK ("source" IN ('online', 'offline-sync', 'venue-station', 'mobile-scan', 'mobile-manual', 'api'))`);
    expect(sql).toContain(`CHECK ("source" IN ('online', 'offline-sync', 'venue-station', 'mobile-scan', 'mobile-manual', 'enable-backfill', 'api'))`);
    expect(sql).toContain(`CHECK ("actorApiClientId" IS NULL OR "source" = 'api')`);
  });
});
