import { describe, expect, it } from "vitest";
import {
  checkInChangesQuerySchema,
  registrationCollectionQuerySchema,
  registrationDtoSchema,
  registrationQuerySchema,
} from "@/lib/api/v1/schemas";
import {
  hasIncludeScopes,
  isChildRegistration,
  registrationAnswers,
  registrationContact,
  registrationDisplayName,
  registrationFieldDto,
} from "@/lib/api/v1/registrationDto";
import { compareFeedPositions, FEED_SETTLE_SECONDS, feedPositionBefore, nextFeedPosition } from "@/lib/api/v1/checkInFeed";
import { decodeCursor, decodeFeedCursor, decodeOrderCursor, encodeCursor, encodeFeedCursor } from "@/lib/api/v1/pagination";
import { anonymisedEmail } from "@/lib/personalData/placeholder";

/*
 * The machine API reads with personal data (docs/API.md): the include list
 * and its scopes, names, contact details, answers by question key, and the
 * check-in feed's position rules.
 */

describe("registration query", () => {
  it("parses a comma-separated include list and refuses unknown or repeated parts", () => {
    expect(registrationCollectionQuerySchema.parse({ include: "contact,answers" })).toMatchObject({ include: ["contact", "answers"], limit: 50 });
    expect(registrationCollectionQuerySchema.parse({ include: "attendance" }).include).toEqual(["attendance"]);
    expect(registrationCollectionQuerySchema.parse({}).include).toBeUndefined();
    expect(registrationCollectionQuerySchema.safeParse({ include: "contact,contact" }).success).toBe(false);
    expect(registrationCollectionQuerySchema.safeParse({ include: "tickets" }).success).toBe(false);
    expect(registrationCollectionQuerySchema.safeParse({ include: "" }).success).toBe(false);
    expect(registrationCollectionQuerySchema.safeParse({ include: "contact," }).success).toBe(false);
    expect(registrationQuerySchema.parse({ include: "answers" }).include).toEqual(["answers"]);
  });

  it("accepts every registration status and refuses other parameters", () => {
    for (const status of ["CONFIRMED", "WAITLISTED", "PENDING_APPROVAL", "REJECTED"]) {
      expect(registrationCollectionQuerySchema.safeParse({ status }).success).toBe(true);
    }
    expect(registrationCollectionQuerySchema.safeParse({ status: "CANCELLED" }).success).toBe(false);
    expect(registrationCollectionQuerySchema.safeParse({ organisationId: "other" }).success).toBe(false);
    expect(registrationQuerySchema.safeParse({ limit: "5" }).success).toBe(false);
  });

  it("needs the matching scope for each part", () => {
    const scopes = new Set(["registrations:read", "participants:contact:read"]);
    expect(hasIncludeScopes([], scopes)).toBe(true);
    expect(hasIncludeScopes(["contact"], scopes)).toBe(true);
    expect(hasIncludeScopes(["contact", "answers"], scopes)).toBe(false);
    expect(hasIncludeScopes(["attendance"], scopes)).toBe(false);
    expect(hasIncludeScopes(["attendance"], new Set(["participants:attendance:read"]))).toBe(true);
    expect(hasIncludeScopes(["answers"], new Set(["participants:answers:read"]))).toBe(true);
  });

  it("refuses private fields on the registration DTO", () => {
    const base = { id: "r1", status: "CONFIRMED", displayName: "Alex", registeredAt: "2030-01-01T00:00:00.000Z", teamId: null, isCrew: false, isWalkIn: false, isChild: false, guardianRegistrationId: null };
    expect(registrationDtoSchema.safeParse(base).success).toBe(true);
    for (const leak of [{ checkInToken: "x" }, { userId: "u" }, { attendeeKey: "guest:a@example.test" }, { guardianConsentAt: "2030-01-01T00:00:00.000Z" }, { passId: "p" }]) {
      expect(registrationDtoSchema.safeParse({ ...base, ...leak }).success).toBe(false);
    }
    expect(registrationDtoSchema.safeParse({ ...base, contact: { email: "a@example.test", guardianName: null, guardianEmail: null, phone: "1" } }).success).toBe(false);
  });
});

describe("registration shaping", () => {
  it("names a registrant by account, then by the name given, then neutrally", () => {
    expect(registrationDisplayName({ guestName: "Guest", user: { name: " Account " } })).toBe("Account");
    expect(registrationDisplayName({ guestName: " Guest ", user: { name: "  " } })).toBe("Guest");
    expect(registrationDisplayName({ guestName: null, user: null })).toBe("Participant");
  });

  it("recognises children by their dedupe key only", () => {
    expect(isChildRegistration("child:rsvp_1:1")).toBe(true);
    expect(isChildRegistration("guest:child@example.test")).toBe(false);
    expect(isChildRegistration("pass:abc")).toBe(false);
  });

  it("returns the account address first and never an anonymised placeholder", () => {
    expect(registrationContact({ attendeeKey: "user:u1", guestEmail: "typed@example.test", guardianName: null, guardianEmail: null, user: { email: "account@example.test" } }))
      .toEqual({ email: "account@example.test", guardianName: null, guardianEmail: null });
    expect(registrationContact({ attendeeKey: "guest:g", guestEmail: "guest@example.test", guardianName: null, guardianEmail: null, user: null }).email).toBe("guest@example.test");
    expect(registrationContact({ attendeeKey: "removed:r1", guestEmail: anonymisedEmail("r1"), guardianName: null, guardianEmail: null, user: null }).email).toBeNull();
  });

  it("gives a child's parent only on child registrations", () => {
    const parent = { guardianName: "Alex Example", guardianEmail: "alex@example.test" };
    expect(registrationContact({ attendeeKey: "child:r1:1", guestEmail: "alex@example.test", user: null, ...parent }))
      .toEqual({ email: "alex@example.test", guardianName: "Alex Example", guardianEmail: "alex@example.test" });
    expect(registrationContact({ attendeeKey: "guest:x", guestEmail: "x@example.test", user: null, ...parent }))
      .toEqual({ email: "x@example.test", guardianName: null, guardianEmail: null });
    expect(registrationContact({ attendeeKey: "child:r1:2", guestEmail: anonymisedEmail("c"), user: null, guardianName: "Deleted person", guardianEmail: anonymisedEmail("c") }).guardianEmail).toBeNull();
  });

  it("keys answers by question, with several choices as a list in option order", () => {
    const fields = [
      { id: "f1", key: "size", type: "SELECT" as const, options: ["S", "M", "L"] },
      { id: "f2", key: "diet", type: "MULTI_SELECT" as const, options: ["Vegan", "Vegetarian", "No nuts"] },
      { id: "f3", key: "first", type: "CHECKBOX" as const, options: null },
      { id: "f4", key: "years", type: "NUMBER" as const, options: null },
      { id: "f5", key: "arrival", type: "DATE" as const, options: null },
      { id: "f6", key: "unanswered", type: "TEXT" as const, options: null },
    ];
    const none = { valueText: null, valueBool: null, valueNumber: null, valueDate: null };
    const answers = [
      { ...none, fieldId: "f1", valueText: "M" },
      { ...none, fieldId: "f2", valueText: "No nuts" },
      { ...none, fieldId: "f2", valueText: "Halal (typed in)" },
      { ...none, fieldId: "f2", valueText: "Vegan" },
      { ...none, fieldId: "f3", valueBool: false },
      { ...none, fieldId: "f4", valueNumber: 0 },
      { ...none, fieldId: "f5", valueDate: new Date("2030-02-28T00:00:00.000Z") },
      { ...none, fieldId: "gone", valueText: "an answer to a removed question" },
    ];
    expect(registrationAnswers(fields, answers)).toEqual({
      size: "M",
      diet: ["Vegan", "No nuts", "Halal (typed in)"],
      first: false,
      years: 0,
      arrival: "2030-02-28",
    });
  });

  it("lists options and Other only for choice questions", () => {
    const base = { key: "k", label: "Label", required: false, helpText: "" };
    expect(registrationFieldDto({ ...base, type: "RADIO", options: [" A ", "B", 3], settings: { allowOther: true } })).toMatchObject({ options: ["A", "B"], allowOther: true });
    expect(registrationFieldDto({ ...base, type: "TEXT", options: ["ignored"], settings: { allowOther: true } })).toMatchObject({ options: null, allowOther: false });
    expect(registrationFieldDto({ ...base, type: "SELECT", options: null, settings: null })).toMatchObject({ options: [], allowOther: false });
  });
});

describe("check-in feed positions", () => {
  const at = (iso: string) => new Date(iso);

  it("round-trips a feed cursor, including the empty id, and keeps the cursor kinds apart", () => {
    const cursor = { at: at("2030-03-01T09:00:00.000Z"), id: "" };
    expect(decodeFeedCursor(encodeFeedCursor(cursor))).toEqual(cursor);
    expect(decodeFeedCursor(encodeCursor(at("2030-03-01T09:00:00.000Z"), "x"))).toBeNull();
    expect(decodeCursor(encodeFeedCursor(cursor))).toBeNull();
    expect(decodeOrderCursor(encodeFeedCursor(cursor))).toBeNull();
    expect(decodeFeedCursor("not-a-cursor")).toBeNull();
  });

  it("orders positions by time, then id", () => {
    expect(compareFeedPositions({ at: at("2030-01-01T00:00:00.000Z"), id: "b" }, { at: at("2030-01-01T00:00:00.001Z"), id: "a" })).toBeLessThan(0);
    expect(compareFeedPositions({ at: at("2030-01-01T00:00:00.000Z"), id: "b" }, { at: at("2030-01-01T00:00:00.000Z"), id: "a" })).toBeGreaterThan(0);
    expect(compareFeedPositions(feedPositionBefore(at("2030-01-01T00:00:00.000Z")), { at: at("2030-01-01T00:00:00.000Z"), id: "a" })).toBeLessThan(0);
  });

  it("continues after the last change while more are ready", () => {
    const lastRow = { at: at("2030-03-01T09:00:00.000Z"), id: "c5" };
    expect(nextFeedPosition({ from: null, lastRow, hasMore: true, horizon: at("2030-03-01T10:00:00.000Z") })).toEqual(lastRow);
  });

  it("moves up to the horizon once every settled change was handed out, even on an empty page", () => {
    const horizon = at("2030-03-01T10:00:00.000Z");
    expect(nextFeedPosition({ from: null, lastRow: null, hasMore: false, horizon })).toEqual({ at: horizon, id: "" });
    expect(nextFeedPosition({ from: { at: at("2030-03-01T08:00:00.000Z"), id: "c1" }, lastRow: { at: at("2030-03-01T09:00:00.000Z"), id: "c2" }, hasMore: false, horizon }))
      .toEqual({ at: horizon, id: "" });
  });

  it("never moves a cursor backwards", () => {
    const ahead = { at: at("2030-03-01T11:00:00.000Z"), id: "" };
    expect(nextFeedPosition({ from: ahead, lastRow: null, hasMore: false, horizon: at("2030-03-01T10:00:00.000Z") })).toEqual(ahead);
  });

  it("waits long enough for any writing transaction to finish", () => {
    // The longest writing transactions (capacity work) time out after 15 seconds.
    expect(FEED_SETTLE_SECONDS).toBeGreaterThanOrEqual(30);
  });

  it("takes a cursor or a start time, not both", () => {
    expect(checkInChangesQuerySchema.safeParse({ since: "2030-03-01T09:00:00.000Z" }).success).toBe(true);
    expect(checkInChangesQuerySchema.safeParse({ cursor: "abc", since: "2030-03-01T09:00:00.000Z" }).success).toBe(false);
    expect(checkInChangesQuerySchema.safeParse({ since: "yesterday" }).success).toBe(false);
    expect(checkInChangesQuerySchema.safeParse({ limit: "101" }).success).toBe(false);
    expect(checkInChangesQuerySchema.safeParse({ registrationId: "r1" }).success).toBe(false);
  });
});
