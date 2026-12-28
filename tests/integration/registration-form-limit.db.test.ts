import { randomUUID } from "node:crypto";
import { EventStatus, MembershipRole } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/*
 * The number of questions on one event's registration form
 * (MAX_EVENT_QUESTIONS, lib/registrationFields.ts): adding stops at the cap,
 * while a form that already holds more can still be edited, reordered and
 * trimmed, and its registrations still fit the answers schema.
 */

const identity = vi.hoisted(() => ({ id: "" }));
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id } } : null) }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { prisma } from "@/lib/db";
import { deleteEventRegistrationField, reorderEventRegistrationFields, upsertEventRegistrationField } from "@/app/actions/registration-form";
import { MAX_EVENT_QUESTIONS, submittedAnswersSchema } from "@/lib/registrationFields";

const suffix = randomUUID().replaceAll("-", "");
const orgSlug = `form-limit-${suffix}`;
let organisationId = "";
let organiserId = "";
let eventId = "";
let formId = "";

const seed = (from: number, count: number) =>
  prisma.eventRegistrationField.createMany({
    data: Array.from({ length: count }, (_, index) => ({ formId, key: `q_${from + index}`, label: `Question ${from + index}`, type: "TEXT" as const, sortOrder: from + index })),
  });
const add = (label: string) => upsertEventRegistrationField({ organisationSlug: orgSlug, eventId, label, type: "TEXT", required: false });
const count = () => prisma.eventRegistrationField.count({ where: { formId } });

describe("questions per event form", () => {
  beforeAll(async () => {
    const organisation = await prisma.organisation.create({ data: { name: `Form limit ${suffix}`, slug: orgSlug } });
    organisationId = organisation.id;
    const user = await prisma.user.create({ data: { name: "Form organiser", email: `form-organiser-${suffix}@example.test`, emailVerified: new Date() } });
    organiserId = user.id;
    identity.id = organiserId;
    await prisma.membership.create({ data: { userId: organiserId, organisationId, role: MembershipRole.ADMIN } });
    const event = await prisma.event.create({
      data: {
        organisationId,
        title: "Form limit event",
        slug: `form-limit-${suffix}`,
        startDateTime: new Date("2035-01-01T10:00:00.000Z"),
        endDateTime: new Date("2035-01-02T10:00:00.000Z"),
        timezone: "UTC",
        status: EventStatus.DRAFT,
      },
    });
    eventId = event.id;
    formId = (await prisma.eventRegistrationForm.create({ data: { eventId } })).id;
  });

  afterAll(async () => {
    if (organisationId) await prisma.organisation.delete({ where: { id: organisationId } });
    if (organiserId) await prisma.user.delete({ where: { id: organiserId } });
    await prisma.$disconnect();
  });

  it("adds questions up to the cap and refuses the next one", async () => {
    await seed(1, MAX_EVENT_QUESTIONS - 1);
    expect((await add("The last one")).ok).toBe(true);
    await expect(count()).resolves.toBe(MAX_EVENT_QUESTIONS);
    const refused = await add("One too many");
    expect(refused).toEqual({ ok: false, error: `A form can have up to ${MAX_EVENT_QUESTIONS} questions. Remove one before adding another.` });
    await expect(count()).resolves.toBe(MAX_EVENT_QUESTIONS);
  });

  it("still edits, reorders and trims a form that already holds more", async () => {
    await seed(MAX_EVENT_QUESTIONS + 1, 20);
    const fields = await prisma.eventRegistrationField.findMany({ where: { formId }, orderBy: { sortOrder: "asc" }, select: { id: true, key: true } });
    expect(fields).toHaveLength(MAX_EVENT_QUESTIONS + 20);

    const first = fields[0]!;
    expect((await upsertEventRegistrationField({ organisationSlug: orgSlug, eventId, fieldId: first.id, label: "Renamed", type: "TEXT", required: true })).ok).toBe(true);
    await expect(prisma.eventRegistrationField.findUnique({ where: { id: first.id }, select: { label: true, required: true } })).resolves.toEqual({ label: "Renamed", required: true });

    const reversed = fields.map((field) => field.id).reverse();
    expect((await reorderEventRegistrationFields({ organisationSlug: orgSlug, eventId, fieldIds: reversed })).ok).toBe(true);
    const reordered = await prisma.eventRegistrationField.findMany({ where: { formId }, orderBy: { sortOrder: "asc" }, select: { id: true } });
    expect(reordered[0]!.id).toBe(reversed[0]);

    // One answer per question of the oversized form still fits a registration.
    expect(submittedAnswersSchema.safeParse(Object.fromEntries(fields.map((field) => [field.key, "x"]))).success).toBe(true);

    expect((await add("Still too many")).ok).toBe(false);
    expect((await deleteEventRegistrationField({ organisationSlug: orgSlug, eventId, fieldId: first.id })).ok).toBe(true);
    await expect(count()).resolves.toBe(MAX_EVENT_QUESTIONS + 19);
  });
});
