import { Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { z } from "@/lib/zod";
import { containsNulCharacter, NUL_CHARACTER_MESSAGE } from "@/lib/nulCharacter";
import { isNulCharacterDatabaseError } from "@/lib/nulCharacterDatabase";
import { isInvalidTextInputNoise } from "@/lib/opsAlerts";
import { createOrganisationSchema, rsvpGuestSchema } from "@/lib/validators";

const NUL = "\u0000";

describe("containsNulCharacter", () => {
  it("finds a NUL in strings, nested values and object keys", () => {
    expect(containsNulCharacter(`a${NUL}`)).toBe(true);
    expect(containsNulCharacter({ a: [{ b: ["x", `y${NUL}`] }] })).toBe(true);
    expect(containsNulCharacter({ [`k${NUL}`]: "v" })).toBe(true);
  });

  it("accepts other control characters and non-text values", () => {
    expect(containsNulCharacter("line one\n\tline two\r\u0007")).toBe(false);
    expect(containsNulCharacter({ a: 1, b: true, c: null, d: undefined, e: [2, "x"] })).toBe(false);
    expect(containsNulCharacter(new Date())).toBe(false);
  });

  it("terminates on cyclic values", () => {
    const cyclic: Record<string, unknown> = { name: "x" };
    cyclic.self = cyclic;
    expect(containsNulCharacter(cyclic)).toBe(false);
  });
});

describe("@/lib/zod", () => {
  it("refuses a NUL in every z.string(), before its other checks, with the shared message", () => {
    const result = z.string().trim().min(5).safeParse(`ab${NUL}`);
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.message)).toEqual([NUL_CHARACTER_MESSAGE]);
    expect(z.string().email().safeParse(`a${NUL}@example.test`).success).toBe(false);
    expect(z.string().optional().safeParse(undefined).success).toBe(true);
  });

  it("keeps newlines, tabs and other text valid", () => {
    expect(z.string().parse("line one\n\tline two")).toBe("line one\n\tline two");
    expect(z.string().trim().parse("  Anaïs 李  ")).toBe("Anaïs 李");
  });

  it("refuses a NUL in z.url() and anywhere inside z.any()", () => {
    expect(z.url().safeParse(`https://example.test/a${NUL}`).success).toBe(false);
    expect(z.url().safeParse("https://example.test/a").success).toBe(true);
    expect(z.any().safeParse({ a: [`x${NUL}`] }).success).toBe(false);
    expect(z.any().safeParse({ a: ["x\ty"] }).success).toBe(true);
  });

  it("refuses a NUL anywhere inside z.unknown() and record keys", () => {
    const answers = z.record(z.string(), z.unknown());
    expect(answers.safeParse({ note: `x${NUL}` }).success).toBe(false);
    expect(answers.safeParse({ choices: ["a", `b${NUL}`] }).success).toBe(false);
    expect(answers.safeParse({ [`no${NUL}te`]: "x" }).success).toBe(false);
    expect(answers.safeParse({ note: "x\ny", count: 2, agreed: true }).success).toBe(true);
  });

  it("applies to the application schemas", () => {
    const org = createOrganisationSchema.safeParse({ name: `Org${NUL}`, slug: "org", logoUrl: "" });
    expect(org.success).toBe(false);
    expect(org.error?.issues[0]).toMatchObject({ path: ["name"], message: NUL_CHARACTER_MESSAGE });
    const rsvp = rsvpGuestSchema.safeParse({ orgSlug: "org", eventSlug: "event", guestEmail: "g@example.test", name: "Guest", answers: { note: `x${NUL}` } });
    expect(rsvp.success).toBe(false);
  });
});

const clientVersion = "6.19.3";
const rawError = (sqlState: string) =>
  new Prisma.PrismaClientKnownRequestError(`Raw query failed. Code: \`${sqlState}\`.`, { code: "P2010", clientVersion, meta: { code: sqlState } });
const engineText = (sqlState: string) =>
  `Invalid \`prisma.organisation.findUnique()\` invocation:\n\nError occurred during query execution:\nConnectorError(ConnectorError { user_facing_error: None, kind: QueryError(PostgresError { code: "${sqlState}", message: "invalid byte sequence", severity: "ERROR", detail: None, column: None, hint: None }), transient: false })`;
const engineError = (sqlState: string) => new Prisma.PrismaClientUnknownRequestError(engineText(sqlState), { clientVersion });

describe("isNulCharacterDatabaseError", () => {
  it("matches Prisma's raw-query and engine errors by SQLSTATE 22021 and 22P05", () => {
    expect(isNulCharacterDatabaseError(rawError("22021"))).toBe(true);
    expect(isNulCharacterDatabaseError(rawError("22P05"))).toBe(true);
    expect(isNulCharacterDatabaseError(engineError("22021"))).toBe(true);
    expect(isNulCharacterDatabaseError(new Error("wrapped", { cause: engineError("22P05") }))).toBe(true);
  });

  it("does not match other SQLSTATEs, error classes or look-alike text", () => {
    expect(isNulCharacterDatabaseError(rawError("23505"))).toBe(false);
    expect(isNulCharacterDatabaseError(engineError("57014"))).toBe(false);
    expect(isNulCharacterDatabaseError(new Prisma.PrismaClientKnownRequestError("Unique constraint failed", { code: "P2002", clientVersion }))).toBe(false);
    // Errors that echo request values into their text never match, whatever the text says.
    expect(isNulCharacterDatabaseError(new Prisma.PrismaClientValidationError(engineText("22021"), { clientVersion }))).toBe(false);
    expect(isNulCharacterDatabaseError(new Error(engineText("22021")))).toBe(false);
    expect(isNulCharacterDatabaseError({ code: "P2010", meta: { code: "22021" } })).toBe(false);
    expect(isNulCharacterDatabaseError(null)).toBe(false);
    expect(isNulCharacterDatabaseError("22021")).toBe(false);
  });

  it("keeps an uncaught refusal out of operational alerts", () => {
    expect(isInvalidTextInputNoise([new Error("x", { cause: rawError("22021") })])).toBe(true);
    expect(isInvalidTextInputNoise([engineError("22021")])).toBe(true);
    // A log line's text alone never suppresses an alert.
    expect(isInvalidTextInputNoise([engineText("22021")])).toBe(false);
    expect(isInvalidTextInputNoise([new Error("read ECONNRESET")])).toBe(false);
  });
});
