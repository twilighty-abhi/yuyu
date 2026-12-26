import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  canonicalJson,
  idempotencyKeyDigest,
  isStoredWriteStatus,
  parseIdempotencyKey,
  writeRequestDigest,
} from "@/lib/api/v1/idempotencyKey";
import { apiFieldErrors, classifyCoreFailure, descriptionToAboutHtml, WRITE_ERROR_STATUS, writeRetryAfterSource } from "@/lib/api/v1/writeResults";
import { CHECK_IN_SETTINGS_CHANGED, REGISTRATION_BUSY_MESSAGE, RSVP_CHANGED_CONCURRENTLY_MESSAGE } from "@/lib/transactionBusy";
import { API_ERROR_CODES, checkInRequestSchema, eventCreateRequestSchema, eventUpdateRequestSchema, registrationCreateRequestSchema } from "@/lib/api/v1/schemas";
import { machineApiLimiterFor } from "@/lib/api/v1/limiter";

/*
 * Machine API writes (docs/API.md#writes): the idempotency key rules, the
 * mapping of core refusals to API errors, the plain-text description and the
 * strict request bodies. The database behaviour is in
 * tests/integration/api-v1-writes.db.test.ts.
 */

describe("Idempotency-Key header", () => {
  it("accepts 1 to 255 visible ASCII characters and nothing else", () => {
    expect(parseIdempotencyKey("8e03978e-40d5-43e8-bc93-6894a57f9324")).toBe("8e03978e-40d5-43e8-bc93-6894a57f9324");
    expect(parseIdempotencyKey("  order-42  ")).toBe("order-42");
    expect(parseIdempotencyKey("x".repeat(255))).toBe("x".repeat(255));
    expect(parseIdempotencyKey(null)).toBeNull();
    expect(parseIdempotencyKey("")).toBeNull();
    expect(parseIdempotencyKey("x".repeat(256))).toBeNull();
    expect(parseIdempotencyKey("with space")).toBeNull();
    expect(parseIdempotencyKey("naïve")).toBeNull();
  });

  it("stores only a 32-byte digest of the key", () => {
    const digest = idempotencyKeyDigest("order-42");
    expect(digest).toHaveLength(32);
    expect(digest.toString("utf8")).not.toContain("order-42");
    expect(idempotencyKeyDigest("order-42").equals(digest)).toBe(true);
    expect(idempotencyKeyDigest("order-43").equals(digest)).toBe(false);
  });
});

describe("write request fingerprint", () => {
  it("ignores key order, spacing and undefined fields", () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { z: true, y: null }], c: "x" }, e: undefined })).toBe('{"a":{"c":"x","d":[1,{"y":null,"z":true}]},"b":1}');
    const one = writeRequestDigest("post", "/api/v1/events/e1/registrations", JSON.parse('{ "name": "Alex", "email": "a@example.test" }'));
    const two = writeRequestDigest("POST", "/api/v1/events/e1/registrations", { email: "a@example.test", name: "Alex" });
    expect(one.equals(two)).toBe(true);
  });

  it("differs by method, path and body", () => {
    const base = writeRequestDigest("POST", "/api/v1/events/e1/registrations/r1/approve", {});
    expect(writeRequestDigest("POST", "/api/v1/events/e1/registrations/r1/reject", {}).equals(base)).toBe(false);
    expect(writeRequestDigest("PATCH", "/api/v1/events/e1/registrations/r1/approve", {}).equals(base)).toBe(false);
    expect(writeRequestDigest("POST", "/api/v1/events/e1/registrations/r1/approve", { notify: true }).equals(base)).toBe(false);
  });

  it("keeps successes and refusals, never rate limits or server errors", () => {
    for (const status of [200, 201, 400, 404, 409, 422]) expect(isStoredWriteStatus(status)).toBe(true);
    for (const status of [429, 500, 503]) expect(isStoredWriteStatus(status)).toBe(false);
  });

  it("counts every write in the smaller write bucket", () => {
    expect(machineApiLimiterFor("POST")).toBe("apiWrite");
    expect(machineApiLimiterFor("PATCH", "apiRead")).toBe("apiWrite");
  });
});

describe("core refusals as API errors", () => {
  it("gives every error code a status", () => {
    expect(Object.keys(WRITE_ERROR_STATUS).sort()).toEqual([...API_ERROR_CODES].sort());
  });

  it("passes the core's machine codes through with the core's message", () => {
    expect(classifyCoreFailure({ ok: false, error: "Register on the group page.", code: "PASS_REQUIRED" }, "registration")).toEqual({
      status: 409,
      body: { error: { code: "PASS_REQUIRED", message: "Register on the group page." } },
    });
    expect(classifyCoreFailure({ ok: false, error: "Limit.", code: "CONFIRMATION_EMAIL_LIMIT" }, "registrationChange").status).toBe(429);
    expect(classifyCoreFailure({ ok: false, error: "Drafts only.", code: "DRAFT_ONLY" }, "event").status).toBe(409);
    expect(classifyCoreFailure({ ok: false, error: "Team.", code: "TEAM_MEMBER" }, "registrationChange").body).toMatchObject({ error: { code: "TEAM_MEMBER" } });
    expect(classifyCoreFailure({ ok: false, error: "Children.", code: "HAS_CHILDREN" }, "registrationChange").body).toMatchObject({ error: { code: "HAS_CHILDREN" } });
    // A web-only code is never passed through: the contract does not grow by accident.
    expect(classifyCoreFailure({ ok: false, error: "Something else.", code: "JUDGING_CLOSED" }, "registrationChange").body).toMatchObject({ error: { code: "CONFLICT" } });
  });

  it("answers every not-found with the generic 404 message", () => {
    for (const error of ["RSVP not found.", "Event not found.", "Organisation not found."]) {
      expect(classifyCoreFailure({ ok: false, error }, "registrationChange")).toEqual({
        status: 404,
        body: { error: { code: "RESOURCE_NOT_FOUND", message: "The requested resource was not found." } },
      });
    }
  });

  it("classifies overrides, limits, permissions, input and state", () => {
    expect(classifyCoreFailure({ ok: false, error: "Waitlisted.", needsForce: true }, "checkIn").body).toMatchObject({ error: { code: "NEEDS_FORCE", message: "Waitlisted." } });
    expect(classifyCoreFailure({ ok: false, error: "Too many attendee updates. Try again shortly." }, "registrationChange").status).toBe(429);
    expect(classifyCoreFailure({ ok: false, error: "You do not have permission to manage attendees." }, "registrationChange").body).toMatchObject({ error: { code: "INSUFFICIENT_SCOPE" } });
    expect(classifyCoreFailure({ ok: false, error: "This email is already registered for this event." }, "registration").body).toMatchObject({ error: { code: "ALREADY_REGISTERED" } });
    expect(classifyCoreFailure({ ok: false, error: "T-shirt size is required." }, "registration").body).toMatchObject({ error: { code: "INVALID_REQUEST", message: "T-shirt size is required." } });
    expect(classifyCoreFailure({ ok: false, error: "Start time must be now or in the future." }, "event").status).toBe(400);
    expect(classifyCoreFailure({ ok: false, error: "Only pending requests can be approved." }, "registrationChange")).toEqual({
      status: 409,
      body: { error: { code: "CONFLICT", message: "Only pending requests can be approved." } },
    });
    expect(classifyCoreFailure({ ok: false, error: "Could not update event." }, "event").status).toBe(500);
  });

  it("answers a race with a retryable 503 BUSY that is never stored with the key", () => {
    const cases: Array<[string, "registration" | "registrationChange" | "checkIn"]> = [
      [REGISTRATION_BUSY_MESSAGE, "registration"],
      [REGISTRATION_BUSY_MESSAGE, "registrationChange"],
      [CHECK_IN_SETTINGS_CHANGED, "checkIn"],
      [RSVP_CHANGED_CONCURRENTLY_MESSAGE, "registrationChange"],
    ];
    for (const [error, kind] of cases) {
      const outcome = classifyCoreFailure({ ok: false, error }, kind);
      expect(outcome).toEqual({ status: 503, body: { error: { code: "BUSY", message: error } } });
      expect(isStoredWriteStatus(outcome.status)).toBe(false);
    }
    // Only the known race messages: other text that mentions "busy" is not retryable.
    expect(classifyCoreFailure({ ok: false, error: "The busy desk refused this." }, "registrationChange").status).toBe(409);
  });

  it("names the Retry-After source for every retryable outcome", () => {
    expect(writeRetryAfterSource(classifyCoreFailure({ ok: false, error: REGISTRATION_BUSY_MESSAGE }, "registration"))).toBe("busy");
    expect(writeRetryAfterSource(classifyCoreFailure({ ok: false, error: "Limit.", code: "CONFIRMATION_EMAIL_LIMIT" }, "registration"))).toBe("apiConfirmationEmail");
    expect(writeRetryAfterSource(classifyCoreFailure({ ok: false, error: "Too many attendee updates. Try again shortly." }, "registrationChange"))).toBe("apiMutation");
    expect(writeRetryAfterSource(classifyCoreFailure({ ok: false, error: "Only pending requests can be approved." }, "registrationChange"))).toBeNull();
    expect(writeRetryAfterSource({ status: 201, body: { data: {} } })).toBeNull();
  });

  it("names fields as the API does and never mentions the organisation", () => {
    expect(apiFieldErrors({ guestEmail: ["Valid email required"], organisationSlug: ["Required"], aboutHtml: ["Too long"], title: ["Required"] })).toEqual({
      email: ["Valid email required"],
      description: ["Too long"],
      title: ["Required"],
    });
    const outcome = classifyCoreFailure({ ok: false, error: "Invalid input.", fieldErrors: { guestEmail: ["Valid email required"] } }, "registration");
    expect(outcome).toEqual({ status: 400, body: { error: { code: "INVALID_REQUEST", message: "The request is invalid.", fieldErrors: { email: ["Valid email required"] } } } });
  });
});

describe("event description", () => {
  it("turns plain text into escaped paragraphs", () => {
    expect(descriptionToAboutHtml("Bring something broken.\n\nWe <fix> it & more.\nSee you!")).toBe("<p>Bring something broken.</p><p>We &lt;fix&gt; it &amp; more.<br>See you!</p>");
    expect(descriptionToAboutHtml("  \r\n\r\nOnly one  ")).toBe("<p>Only one</p>");
  });
});

describe("write request bodies", () => {
  it("are strict and bounded", () => {
    expect(registrationCreateRequestSchema.safeParse({ email: "a@example.test", name: "Alex" }).success).toBe(true);
    expect(registrationCreateRequestSchema.safeParse({ email: "a@example.test", name: "Alex", organisationSlug: "other" }).success).toBe(false);
    expect(registrationCreateRequestSchema.safeParse({ email: "a@example.test", name: "Alex", answers: Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`q${i}`, "x"])) }).success).toBe(false);
    expect(registrationCreateRequestSchema.safeParse({ email: "a@example.test", name: "Alex", answers: { q: { nested: true } } }).success).toBe(false);
    expect(checkInRequestSchema.safeParse({ day: "2030-03-01", force: true }).success).toBe(true);
    expect(checkInRequestSchema.safeParse({ day: "1 March" }).success).toBe(false);
    expect(eventCreateRequestSchema.safeParse({ title: "T", description: "D", startDateTime: "2030-05-04T10:00", endDateTime: "2030-05-04T12:00", timezone: "UTC", status: "PUBLISHED" }).success).toBe(false);
    expect(eventCreateRequestSchema.safeParse({ title: "T", description: "D", startDateTime: "2030-05-04T10:00", endDateTime: "2030-05-04T12:00", timezone: "UTC", tags: ["a,b"] }).success).toBe(false);
    expect(eventUpdateRequestSchema.safeParse({}).success).toBe(false);
    expect(eventUpdateRequestSchema.safeParse({ coverImageUrl: "/x.webp" }).success).toBe(false);
  });
});

describe("idempotency key migration", () => {
  const sql = fs.readFileSync(path.join(process.cwd(), "prisma/migrations/20270208181600_api_idempotency_keys/migration.sql"), "utf8");

  it("is additive and stores digests only", () => {
    expect(sql).not.toMatch(/\bDROP\s+(TABLE|COLUMN)\b/i);
    expect(sql).not.toMatch(/\bALTER\s+TYPE\b/i);
    expect(sql).toContain(`CREATE TABLE "ApiIdempotencyKey"`);
    expect(sql).toContain(`octet_length("keyHash") = 32 AND octet_length("requestHash") = 32`);
    expect(sql).toContain(`CREATE UNIQUE INDEX "ApiIdempotencyKey_apiClientId_keyHash_key"`);
    expect(sql).toMatch(/REFERENCES "ApiClient"\("id"\) ON DELETE CASCADE/);
    expect(sql).toMatch(/"responseStatus" BETWEEN 200 AND 499/);
  });
});
