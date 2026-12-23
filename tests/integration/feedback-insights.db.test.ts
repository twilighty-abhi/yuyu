import { randomBytes, randomUUID } from "node:crypto";
import { EventPrivacyType, EventStatus, RegistrationFieldType, RsvpStatus } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { loadFeedbackInsights, type InsightField } from "@/lib/eventDashboard/feedback";

/*
 * Feedback depth (lib/eventDashboard/feedback.ts): choice questions that are
 * not ratings are counted per option with typed-in answers folded into
 * "Other"; responses are counted per day in the event's time zone; the
 * response rate uses a separate count of checked-in guests. Anonymous
 * responses count like any other, and another event's form never does.
 */

const suffix = randomUUID().replace(/-/g, "");
let orgId: string;
let counter = 0;

async function makeEvent(timezone = "UTC") {
  counter += 1;
  const start = new Date("2026-11-05T18:00:00Z");
  return prisma.event.create({
    data: {
      organisationId: orgId,
      title: `Feedback event ${counter}`,
      slug: `feedback-event-${counter}-${suffix}`,
      startDateTime: start,
      endDateTime: new Date(start.getTime() + 3 * 3_600_000),
      timezone,
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      page: { create: { isPublished: true } },
    },
  });
}

async function addGuest(eventId: string, extra: { checkedIn?: boolean; isCrew?: boolean; status?: RsvpStatus } = {}) {
  counter += 1;
  const email = `feedback-guest-${counter}-${suffix}@example.test`;
  return prisma.rSVP.create({
    data: { eventId, status: extra.status ?? RsvpStatus.CONFIRMED, attendeeKey: `guest:${email}`, guestEmail: email, guestName: `Guest ${counter}`, isCrew: extra.isCrew ?? false, checkedInAt: extra.checkedIn ? new Date() : null },
  });
}

type FieldSpec = { key: string; label: string; type: RegistrationFieldType; options: string[] };

async function makeForm(eventId: string, specs: FieldSpec[]) {
  const form = await prisma.eventFeedbackForm.create({ data: { eventId } });
  const fields: Array<InsightField & { key: string }> = [];
  for (const [index, spec] of specs.entries()) {
    const field = await prisma.eventFeedbackField.create({ data: { formId: form.id, key: spec.key, label: spec.label, type: spec.type, options: spec.options, sortOrder: index } });
    fields.push({ id: field.id, key: spec.key, label: spec.label, type: spec.type, options: spec.options });
  }
  return { form, fields };
}

async function respond(formId: string, fields: Array<InsightField & { key: string }>, submittedAt: Date, answers: Record<string, string | string[] | boolean>, rsvpId: string | null = null) {
  // A response tied to a registration carries its certificate capability (a CHECK pairs them).
  const response = await prisma.eventFeedbackResponse.create({ data: { formId, submittedAt, rsvpId, certificateToken: rsvpId ? randomBytes(32).toString("base64url") : null } });
  for (const [key, value] of Object.entries(answers)) {
    const field = fields.find((candidate) => candidate.key === key)!;
    const values = Array.isArray(value) ? value : [value];
    for (const item of values) {
      await prisma.eventFeedbackAnswer.create({
        data: {
          responseId: response.id,
          fieldId: field.id,
          fieldKey: field.key,
          fieldLabel: field.label,
          fieldType: field.type,
          valueText: typeof item === "string" ? item : null,
          valueBool: typeof item === "boolean" ? item : null,
        },
      });
    }
  }
}

beforeAll(async () => {
  orgId = (await prisma.organisation.create({ data: { name: "Feedback insights org", slug: `feedback-insights-${suffix}` } })).id;
});

afterAll(async () => {
  await prisma.event.deleteMany({ where: { organisationId: orgId } });
  await prisma.organisation.deleteMany({ where: { id: orgId } });
  await prisma.$disconnect();
});

describe("loadFeedbackInsights depth", () => {
  it("counts choice questions, responses per local day and the checked-in audience", async () => {
    const zone = "Asia/Kolkata";
    const event = await makeEvent(zone);
    const guests = [await addGuest(event.id, { checkedIn: true }), await addGuest(event.id, { checkedIn: true }), await addGuest(event.id, { checkedIn: true }), await addGuest(event.id, { checkedIn: true })];
    await addGuest(event.id);
    await addGuest(event.id, { checkedIn: true, isCrew: true });
    await addGuest(event.id, { checkedIn: true, status: RsvpStatus.WAITLISTED });
    const { form, fields } = await makeForm(event.id, [
      { key: "overall", label: "Overall", type: "RADIO", options: ["Excellent", "Good", "Okay", "Poor"] },
      { key: "heard", label: "How did you hear about us?", type: "RADIO", options: ["Newsletter", "A friend"] },
      { key: "liked", label: "What did you like?", type: "MULTI_SELECT", options: ["Talks", "Food", "People"] },
      { key: "again", label: "Would you come again?", type: "CHECKBOX", options: [] },
      { key: "comments", label: "Comments", type: "TEXTAREA", options: [] },
    ]);
    // 5 Nov 20:00 UTC is 6 Nov 01:30 in Kolkata.
    await respond(form.id, fields, new Date("2026-11-05T20:00:00Z"), { overall: "Good", heard: "Newsletter", liked: ["Talks", "Food"], again: true }, guests[0]!.id);
    await respond(form.id, fields, new Date("2026-11-06T10:00:00Z"), { overall: "Excellent", heard: "A podcast I like", liked: ["Talks"], again: false });
    await respond(form.id, fields, new Date("2026-11-07T10:00:00Z"), { heard: "Newsletter", again: true, comments: "Lovely" });
    await respond(form.id, fields, new Date("2026-11-08T10:00:00Z"), { heard: "   " });
    // After `now`: not on the daily chart yet (still in the total).
    await respond(form.id, fields, new Date("2026-11-20T10:00:00Z"), { heard: "A friend" });

    const other = await makeEvent();
    const otherForm = await makeForm(other.id, [{ key: "heard", label: "Heard", type: "RADIO", options: ["Newsletter", "A friend"] }]);
    await respond(otherForm.form.id, otherForm.fields, new Date("2026-11-06T10:00:00Z"), { heard: "Newsletter" });

    const now = new Date("2026-11-09T12:00:00Z");
    const insights = await loadFeedbackInsights(form.id, fields, { eventId: event.id, timeZone: zone, now });
    expect(insights.responseCount).toBe(5);
    // Confirmed, non-crew guests who were checked in.
    expect(insights.checkedIn).toBe(4);
    // Ratings stay with the rating rows; text stays with the quotes.
    expect(insights.ratings.map((rating) => rating.label)).toEqual(["Overall"]);
    expect(insights.choices.map((choice) => choice.label)).toEqual(["How did you hear about us?", "What did you like?", "Would you come again?"]);
    const [heard, liked, again] = insights.choices;
    expect(heard).toMatchObject({ answered: 4, whole: 4, choices: [{ label: "Newsletter", count: 2 }, { label: "A friend", count: 1 }, { label: "Other", count: 1 }] });
    expect(JSON.stringify(insights.choices)).not.toContain("podcast");
    expect(liked).toMatchObject({ answered: 2, whole: 2, choices: [{ label: "Talks", count: 2 }, { label: "Food", count: 1 }, { label: "People", count: 0 }] });
    expect(again).toMatchObject({ answered: 3, choices: [{ label: "Yes", count: 2 }, { label: "No", count: 1 }] });

    const timeline = insights.timeline!;
    expect(timeline.total).toBe(4);
    expect(timeline.intervalDays).toBe(1);
    // 6 to 8 November in Kolkata: the first response is on the 6th there, and the chart stops at the latest one.
    expect(timeline.columns).toEqual([
      { label: "6 Nov", count: 2 },
      { label: "7 Nov", count: 1 },
      { label: "8 Nov", count: 1 },
    ]);
  });

  it("has no chart and no choices without responses", async () => {
    const event = await makeEvent();
    const { form, fields } = await makeForm(event.id, [{ key: "heard", label: "Heard", type: "SELECT", options: ["Newsletter", "A friend"] }]);
    const insights = await loadFeedbackInsights(form.id, fields, { eventId: event.id, timeZone: "UTC", now: new Date() });
    expect(insights).toMatchObject({ responseCount: 0, choices: [], timeline: null, checkedIn: 0 });
  });
});
