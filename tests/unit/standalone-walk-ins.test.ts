import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
import { doorRegistrationPath, generateDoorKey, hashDoorKey, isDoorKeyShape, walkInAttendeeKey } from "@/lib/doorRegistrationKey";
import { doorRegistrationInputSchema, walkInPersonSchema, walkInRefusalMessage } from "@/lib/core/standaloneWalkIns";
import { registrationClosedReason, WALK_IN_ONLY_CLOSED_REASON } from "@/lib/core/registrationWindow";
import { ANSWERS_MAX, fieldSettingsSchema, settingsForType } from "@/lib/registrationFields";
import { doorQrFileName } from "@/lib/walkInRules";
import { walkInPersonErrors } from "@/components/door/WalkInPersonFields";

/* On-the-spot registration (docs/FEATURES.md): door keys, the walk-in input and the walk-in only registration state. */

describe("door registration keys", () => {
  it("are 256 random bits in base64url, stored only as a hex SHA-256 digest", () => {
    const first = generateDoorKey();
    const second = generateDoorKey();
    expect(first.raw).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(first.raw).not.toBe(second.raw);
    expect(first.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(first.hash).toBe(hashDoorKey(first.raw));
    expect(first.hash).not.toContain(first.raw);
  });

  it("checks the shape before any lookup", () => {
    expect(isDoorKeyShape(generateDoorKey().raw)).toBe(true);
    for (const value of ["", "short", "a".repeat(42), "a".repeat(44), `${"a".repeat(42)}=`, `${"a".repeat(42)}/`, null, 43]) expect(isDoorKeyShape(value)).toBe(false);
  });

  it("builds the door address with the key in the query string, encoded", () => {
    expect(doorRegistrationPath("acme", "launch-day", "K".repeat(43))).toBe(`/acme/launch-day/door?k=${"K".repeat(43)}`);
    expect(doorRegistrationPath("a b", "c/d", "k")).toBe("/a%20b/c%2Fd/door?k=k");
  });

  it("gives walk-ins without an email a random key that never repeats", () => {
    const key = walkInAttendeeKey();
    expect(key).toMatch(/^walkin:[A-Za-z0-9_-]{22}$/);
    expect(walkInAttendeeKey()).not.toBe(key);
  });

  it("names the downloaded QR after the event slug only", () => {
    expect(doorQrFileName("Launch Day!")).toBe("launch-day-door-registration-qr.png");
    expect(doorQrFileName("../..")).toBe("event-door-registration-qr.png");
  });
});

describe("the walk-in input", () => {
  it("trims the name, lowercases the email and treats an empty email as none", () => {
    expect(walkInPersonSchema.parse({ name: "  Ana  ", email: " Ana@Example.TEST " })).toEqual({ name: "Ana", email: "ana@example.test", answers: {} });
    expect(walkInPersonSchema.parse({ name: "Bo", email: "" })).toEqual({ name: "Bo", email: "", answers: {} });
    expect(walkInPersonSchema.parse({ name: "Cy" })).toEqual({ name: "Cy", answers: {} });
  });

  it("refuses a missing name, a bad email, NUL characters, unknown keys and too many answers", () => {
    expect(walkInPersonSchema.safeParse({ name: "  " }).success).toBe(false);
    expect(walkInPersonSchema.safeParse({ name: "a".repeat(201) }).success).toBe(false);
    expect(walkInPersonSchema.safeParse({ name: "Ana", email: "not-an-email" }).success).toBe(false);
    expect(walkInPersonSchema.safeParse({ name: "Ana\u0000" }).success).toBe(false);
    expect(walkInPersonSchema.safeParse({ name: "Ana", status: "CONFIRMED" }).success).toBe(false);
    expect(walkInPersonSchema.safeParse({ name: "Ana", answers: Object.fromEntries(Array.from({ length: ANSWERS_MAX + 1 }, (_, index) => [`q${index}`, "x"])) }).success).toBe(false);
  });

  it("takes only the door form's fields on the public route", () => {
    const base = { orgSlug: "acme", eventSlug: "launch", key: "k".repeat(43), name: "Ana" };
    expect(doorRegistrationInputSchema.safeParse(base).success).toBe(true);
    expect(doorRegistrationInputSchema.safeParse({ ...base, isWalkIn: false }).success).toBe(false);
    expect(doorRegistrationInputSchema.safeParse({ ...base, key: "k".repeat(65) }).success).toBe(false);
  });

  it("checks the same rules in the browser before sending", () => {
    expect(walkInPersonErrors("", "")).toEqual({ name: "Enter a name." });
    expect(walkInPersonErrors("Ana", "nope")).toEqual({ email: "Enter a valid email, or leave it empty." });
    expect(walkInPersonErrors("Ana", "")).toEqual({});
  });

  it("explains every refusal without internal details", () => {
    expect(walkInRefusalMessage({ state: "full", placesTaken: 20, capacity: 20 })).toEqual({ error: "Full: 20 of 20 places taken.", code: "CAPACITY_FULL" });
    expect(walkInRefusalMessage({ state: "already-registered", rsvpId: "r1", status: "CONFIRMED" })).toEqual({ error: expect.stringContaining("already registered"), code: "ALREADY_REGISTERED" });
    expect(JSON.stringify(walkInRefusalMessage({ state: "already-registered", rsvpId: "r1", status: "CONFIRMED" }))).not.toContain("r1");
    expect(walkInRefusalMessage({ state: "not-allowed" }).error).toBe("This event doesn't take walk-ins at the door.");
  });
});

describe("Ask at the door", () => {
  it("is a stored question setting kept out of the public form definition", () => {
    expect(fieldSettingsSchema.parse({ askAtDoor: true })).toEqual({ askAtDoor: true });
    expect(fieldSettingsSchema.safeParse({ askAtDoor: "yes" }).success).toBe(false);
    expect(settingsForType("TEXT", { askAtDoor: true, maxLength: 10 })).toEqual({ maxLength: 10 });
  });
});

describe("walk-in only events", () => {
  const event = { status: "PUBLISHED" as const, startDateTime: new Date(Date.now() + 3_600_000), endDateTime: new Date(Date.now() + 7_200_000), registrationClosesAt: null, registrationLeadMinutes: null };
  it("report online registration closed with a door reason", () => {
    expect(registrationClosedReason({ ...event, entryMode: "WALK_IN" })).toBe(WALK_IN_ONLY_CLOSED_REASON);
    expect(registrationClosedReason({ ...event, entryMode: "BOTH" })).toBeNull();
    expect(registrationClosedReason({ ...event, entryMode: "REGISTRATION_ONLY" })).toBeNull();
  });
});
