import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ prisma: {} }));
vi.mock("@/lib/outbox", () => ({ enqueueRsvpConfirmation: vi.fn(), enqueueGroupBooking: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));

import type { RegistrationFieldType } from "@prisma/client";
import {
  ANSWER_CHOICES_MAX,
  ANSWER_CHOICE_TEXT_MAX,
  ANSWER_KEY_MAX,
  ANSWERS_MAX,
  ANSWER_TEXT_MAX,
  EMAIL_ANSWER_MAX_LENGTH,
  MAX_EVENT_QUESTIONS,
  isBasicEmailAddress,
  submittedAnswersSchema,
} from "@/lib/registrationFields";
import { validateAndNormalizeAnswers } from "@/lib/rsvpCore";
import { manualRsvpSchema, rsvpGuestSchema, rsvpLoggedInSchema, updateRsvpRegistrationSchema } from "@/lib/validators";
import { MAX_CALL_QUESTIONS, proposalContentSchema } from "@/lib/speakerCall";
import { MAX_GROUP_QUESTIONS } from "@/lib/eventGroupRules";
import { SPEAKER_QUESTIONS_MAX } from "@/lib/speakerPortal";
import { walkInPersonSchema } from "@/lib/core/standaloneWalkIns";
import { groupBookingSchema } from "@/lib/core/groupPasses";
import { parseBounceReport } from "@/lib/email/bounceReports";

/*
 * Size limits on submitted registration answers. Every public form
 * (registration, door registration, event groups, speaker calls, the speaker
 * portal) hands its answers to `validateAndNormalizeAnswers`, so the time
 * that takes must grow in step with the input, and the request schemas must
 * refuse an answer set larger than any form can ask for.
 */

const MEGABYTE = 1024 * 1024;
/** Generous for a slow CI runner; a check that is not linear takes minutes at this size. */
const BUDGET_MS = 1_000;

function timed<T>(run: () => T): { result: T; ms: number } {
  const start = performance.now();
  const result = run();
  return { result, ms: performance.now() - start };
}

/** Long values of every shape the email check has to walk: no "@", many "@", many dots, spaces at the end. */
const longValues = (length: number): string[] => [
  "a".repeat(length),
  "@".repeat(length),
  ".".repeat(length),
  `a@${".".repeat(length - 3)}@`,
  `a@${"a.".repeat((length - 4) / 2)}@b`,
  `${"a".repeat(length - 2)}@.`,
  `a@${"a".repeat(length - 3)} `,
  `${"a@".repeat(length / 2)}`,
  `a@b${".c".repeat((length - 4) / 2)} `,
];

const field = (key: string, type: RegistrationFieldType, extra: { required?: boolean; options?: string[]; settings?: unknown } = {}) => ({
  id: `id_${key}`,
  key,
  label: key,
  type,
  required: extra.required ?? false,
  options: extra.options ?? [],
  settings: extra.settings,
});

const validate = (type: RegistrationFieldType, value: unknown, extra: Parameters<typeof field>[2] = {}) =>
  validateAndNormalizeAnswers({ fields: [field("q", type, extra)], answers: { q: value } });

describe("the email shape check", () => {
  const previous = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

  it("accepts and refuses the same values as before", () => {
    const cases = [
      "ada@example.com", "a@b.c", "a.b+c@d-e.co.uk", "a@b..c", "a@.b.c", "a@b.c.", "ada@example", "ada@.com", "ada@com.", "@example.com", "ada@", "ada",
      "", "a@b@c.d", "a b@c.d", "a@b .c", "a@b.c ", "a@b.\tc", "a@b. c", "a@b. c", "a@..", "a@...", "a@.", "a@b.", ".@..c", "a@﻿b.c",
    ];
    for (const value of cases) expect(isBasicEmailAddress(value), JSON.stringify(value)).toBe(previous.test(value));
  });

  it("agrees with the previous check on every short string over a small alphabet", () => {
    const alphabet = ["a", "@", ".", " "];
    const walk = (prefix: string, depth: number) => {
      expect(isBasicEmailAddress(prefix), JSON.stringify(prefix)).toBe(previous.test(prefix));
      if (depth > 0) for (const letter of alphabet) walk(prefix + letter, depth - 1);
    };
    walk("", 7);
  });

  it("answers within the time budget for a megabyte of any shape", () => {
    for (const value of longValues(MEGABYTE)) {
      const { result, ms } = timed(() => isBasicEmailAddress(value));
      expect(result).toBe(false);
      expect(ms).toBeLessThan(BUDGET_MS);
    }
    const { result, ms } = timed(() => isBasicEmailAddress(`${"a".repeat(MEGABYTE)}@example.com`));
    expect(result).toBe(true);
    expect(ms).toBeLessThan(BUDGET_MS);
  });
});

describe("answer validation with long input", () => {
  it("keeps an email answer to 254 characters, checked before its shape", () => {
    const longest = `${"a".repeat(EMAIL_ANSWER_MAX_LENGTH - "@example.com".length)}@example.com`;
    expect(longest).toHaveLength(254);
    expect(validate("EMAIL", `  ${longest.toUpperCase()}  `)).toEqual({ rows: [{ fieldId: "id_q", valueText: longest }] });
    expect(validate("EMAIL", `a${longest}`)).toEqual({ error: "q must be at most 254 characters." });
    expect(validate("EMAIL", "nope")).toEqual({ error: "q must be a valid email." });
    expect(validate("EMAIL", "", { required: true })).toEqual({ error: "q is required." });
  });

  it("refuses a megabyte in any question type within the time budget", () => {
    const types: RegistrationFieldType[] = ["TEXT", "TEXTAREA", "EMAIL", "PHONE", "SELECT", "RADIO", "NUMBER", "DATE"];
    for (const type of types) {
      for (const value of [...longValues(MEGABYTE), "1".repeat(MEGABYTE), `+${"(".repeat(MEGABYTE)}`, "-".repeat(MEGABYTE)]) {
        const { result, ms } = timed(() => validate(type, value));
        expect("error" in result, type).toBe(true);
        expect(ms).toBeLessThan(BUDGET_MS);
      }
    }
  });

  it("refuses more checkbox values than a question can offer", () => {
    const options = Array.from({ length: 100 }, (_, index) => `Option ${index}`);
    const all = validate("MULTI_SELECT", [...options, "Mine"], { options, settings: { allowOther: true } });
    expect("rows" in all && all.rows).toHaveLength(101);
    const many = Array.from({ length: 500_000 }, (_, index) => `x${index}`);
    const { result, ms } = timed(() => validate("MULTI_SELECT", many, { options, settings: { allowOther: true } }));
    expect(result).toEqual({ error: "q contains an invalid option." });
    expect(ms).toBeLessThan(BUDGET_MS);
    expect(validate("MULTI_SELECT", ["x".repeat(201)])).toEqual({ error: "q contains an invalid option." });
    expect(validate("MULTI_SELECT", ["x".repeat(200)])).toEqual({ rows: [{ fieldId: "id_q", valueText: "x".repeat(200) }] });
  });

  it("still takes ordinary phone, number, date and choice answers", () => {
    expect(validate("PHONE", "+44 (7700) 900-123")).toEqual({ rows: [{ fieldId: "id_q", valueText: "+447700900123" }] });
    expect(validate("PHONE", `+44 7700 900123${" ".repeat(60)}`)).toEqual({ error: "q must be a valid phone number (include country code)." });
    expect(validate("NUMBER", "12.5")).toEqual({ rows: [{ fieldId: "id_q", valueNumber: 12.5 }] });
    expect(validate("NUMBER", "1".repeat(65))).toEqual({ error: "q must be a number." });
    const date = validate("DATE", "Thu Oct 15 2026 00:00:00 GMT+0530 (India Standard Time)");
    expect("rows" in date && date.rows[0]!.valueDate).toBeInstanceOf(Date);
    expect(validate("DATE", `2026-10-15${"0".repeat(120)}`)).toEqual({ error: "q must be a valid date." });
    expect(validate("SELECT", "M", { options: ["S", "M"] })).toEqual({ rows: [{ fieldId: "id_q", valueText: "M" }] });
    expect(validate("SELECT", "x".repeat(200))).toEqual({ rows: [{ fieldId: "id_q", valueText: "x".repeat(200) }] });
    expect(validate("SELECT", "x".repeat(201))).toEqual({ error: "q must be at most 200 characters." });
  });
});

describe("the submitted answers schema", () => {
  const key = (index: number) => `q${index}`;

  it("allows more keys than any form can have questions", () => {
    expect(MAX_EVENT_QUESTIONS).toBe(300);
    for (const cap of [MAX_EVENT_QUESTIONS, MAX_GROUP_QUESTIONS, MAX_CALL_QUESTIONS, SPEAKER_QUESTIONS_MAX]) expect(ANSWERS_MAX).toBeGreaterThan(cap);
    const full = Object.fromEntries(Array.from({ length: MAX_EVENT_QUESTIONS }, (_, index) => [`question_${index}`, "x"]));
    expect(submittedAnswersSchema.safeParse(full).success).toBe(true);
    expect(rsvpGuestSchema.safeParse({ orgSlug: "demo", eventSlug: "launch", guestEmail: "ada@example.com", name: "Ada Lovelace", answers: full }).success).toBe(true);
  });

  it("takes the largest answers a form can ask for", () => {
    const answers = {
      ...Object.fromEntries(Array.from({ length: ANSWERS_MAX - 6 }, (_, index) => [key(index), "x"])),
      ["k".repeat(ANSWER_KEY_MAX)]: `  ${"x".repeat(5_000)}\n`,
      choices: Array.from({ length: 101 }, (_, index) => `${index}`.padEnd(200, "x")),
      agreed: true,
      age: 18,
      skipped: null,
      day: "2026-10-15",
    };
    expect(Object.keys(answers)).toHaveLength(ANSWERS_MAX);
    expect(submittedAnswersSchema.parse(answers)).toEqual(answers);
  });

  it("refuses too many keys, a long key and oversized values", () => {
    const refused = (answers: Record<string, unknown>) => expect(submittedAnswersSchema.safeParse(answers).success).toBe(false);
    refused(Object.fromEntries(Array.from({ length: ANSWERS_MAX + 1 }, (_, index) => [key(index), "x"])));
    refused({ ["k".repeat(ANSWER_KEY_MAX + 1)]: "x" });
    refused({ q: "x".repeat(ANSWER_TEXT_MAX + 1) });
    refused({ q: Array.from({ length: ANSWER_CHOICES_MAX + 1 }, () => "x") });
    refused({ q: ["x".repeat(ANSWER_CHOICE_TEXT_MAX + 1)] });
    refused({ q: "a\u0000b" });
    expect(submittedAnswersSchema.safeParse({ q: "x".repeat(ANSWER_TEXT_MAX) }).success).toBe(true);
  });

  it("bounds the answers of every form that takes them", () => {
    const tooLong = { q: "x".repeat(ANSWER_TEXT_MAX + 1) };
    const tooMany = Object.fromEntries(Array.from({ length: ANSWERS_MAX + 1 }, (_, index) => [key(index), "x"]));
    const person = { name: "Ada Lovelace", eventIds: ["event_1"] };
    const booking = { orgSlug: "demo", groupSlug: "fair", contactName: "Ada Lovelace", contactEmail: "ada@example.com" };
    const proposal = { title: "A talk", abstract: "About something." };
    const forms: Array<(answers: Record<string, unknown>) => boolean> = [
      (answers) => rsvpGuestSchema.safeParse({ orgSlug: "demo", eventSlug: "launch", guestEmail: "ada@example.com", name: "Ada Lovelace", answers }).success,
      (answers) => rsvpLoggedInSchema.safeParse({ orgSlug: "demo", eventSlug: "launch", answers }).success,
      (answers) => manualRsvpSchema.safeParse({ organisationSlug: "demo", eventId: "event_1", guestEmail: "ada@example.com", name: "Ada Lovelace", answers }).success,
      (answers) => updateRsvpRegistrationSchema.safeParse({ organisationSlug: "demo", eventId: "event_1", rsvpId: "rsvp_1", answers }).success,
      (answers) => proposalContentSchema.safeParse({ ...proposal, answers }).success,
      (answers) => walkInPersonSchema.safeParse({ name: "Ada Lovelace", answers }).success,
      (answers) => groupBookingSchema.safeParse({ ...booking, people: [{ ...person, answers }] }).success,
      (answers) => groupBookingSchema.safeParse({ ...booking, bookingAnswers: answers, people: [person] }).success,
    ];
    for (const [index, accepts] of forms.entries()) {
      expect(accepts({ diet: "Vegan", topics: ["A", "B"], agreed: true }), `form ${index}`).toBe(true);
      expect(accepts(tooLong), `form ${index}`).toBe(false);
      expect(accepts(tooMany), `form ${index}`).toBe(false);
    }
  });
});

describe("bounce report headers", () => {
  it("reads the addresses at the start of a long envelope header within the time budget", async () => {
    const verp = "bounces+cm5x8k2p90000abcdqrstuvwx.abcdefghijklm@mail.example.org";
    const raw = [`To: <${verp}>, ${"a".repeat(200_000)}`, "From: mailer-daemon@example.net", "Subject: Undelivered", "", "Nothing to see."].join("\r\n");
    const start = performance.now();
    const report = await parseBounceReport(raw);
    expect(performance.now() - start).toBeLessThan(BUDGET_MS);
    expect(report.envelopeAddresses).toContain(verp);
  });

  it("bounds the work for a message with many full-length envelope headers", async () => {
    const verp = "bounces+cm5x8k2p90000abcdqrstuvwx.abcdefghijklm@mail.example.org";
    const names = ["To", "Delivered-To", "X-Original-To", "Envelope-To", "X-Envelope-To"];
    const filler = Array.from({ length: 60 }, (_, index) => `${names[index % names.length]}: ${"a".repeat(4_000)}`);
    const raw = [`Delivered-To: ${verp}`, ...filler, "From: mailer-daemon@example.net", "Subject: Undelivered", "", "Nothing to see."].join("\r\n");
    const start = performance.now();
    const report = await parseBounceReport(raw);
    expect(performance.now() - start).toBeLessThan(200);
    expect(report.envelopeAddresses).toEqual([verp]);
  });

  it("stops reading addresses once it holds as many as it keeps", async () => {
    const many = (prefix: string) => Array.from({ length: 12 }, (_, index) => `${prefix}${index}@example.net`).join(", ");
    const raw = [...["a", "b", "c", "d", "e"].map((prefix) => `To: ${many(prefix)}`), "From: mailer-daemon@example.net", "", "Body."].join("\r\n");
    const report = await parseBounceReport(raw);
    expect(report.envelopeAddresses).toHaveLength(40);
    expect(report.envelopeAddresses).toContain("d3@example.net");
    expect(report.envelopeAddresses).not.toContain("d4@example.net");
  });
});
