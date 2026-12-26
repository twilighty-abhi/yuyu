import { describe, expect, it } from "vitest";
import { decodeCursor, decodeOrderCursor, encodeCursor, encodeOrderCursor } from "@/lib/api/v1/pagination";
import {
  collectionQuerySchema,
  emptyQuerySchema,
  eventDtoSchema,
  feedbackQuestionDtoSchema,
  participantCollectionQuerySchema,
  participantDtoSchema,
  requestsParticipantAttendance,
  seriesDatesQuerySchema,
  seriesDtoSchema,
  sessionDtoSchema,
  speakerDtoSchema,
  teamCollectionQuerySchema,
  teamDtoSchema,
} from "@/lib/api/v1/schemas";
import { API_SCOPE_DESCRIPTIONS, API_SCOPES, apiScopeSchema } from "@/lib/api/v1/scopes";

describe("API v1 contracts", () => {
  it("round-trips a versioned cursor and rejects malformed cursors", () => {
    const value = encodeCursor(new Date("2030-01-01T00:00:00.000Z"), "item_1");
    expect(decodeCursor(value)).toEqual({ v: 1, timestamp: "2030-01-01T00:00:00.000Z", id: "item_1" });
    expect(decodeCursor("not-a-cursor")).toBeNull();
  });

  it("rejects accidental fields in event and participant DTOs", () => {
    const event = {
      id: "event_1", title: "Event", slug: "event", description: "", tags: [], coverImageUrl: null,
      startDateTime: "2030-01-01T00:00:00.000Z", endDateTime: "2030-01-01T01:00:00.000Z", timezone: "UTC",
      location: "", mapLinkUrl: null, isOnline: false, capacity: null, status: "PUBLISHED", privacyType: "PUBLIC",
      registrationMode: "INDIVIDUAL", eventGroup: null,
      createdAt: "2029-01-01T00:00:00.000Z", organisationId: "must-not-leak",
    };
    const clean: Record<string, unknown> = { ...event };
    delete clean.organisationId;
    expect(eventDtoSchema.safeParse(clean).success).toBe(true);
    expect(eventDtoSchema.safeParse({ ...clean, eventGroup: { id: "group_1", role: "ACTIVITY" } }).success).toBe(true);
    expect(eventDtoSchema.safeParse({ ...clean, eventGroup: { id: "group_1", role: "ACTIVITY", slug: "x" } }).success).toBe(false);
    expect(eventDtoSchema.safeParse(event).success).toBe(false);
    expect(participantDtoSchema.safeParse({ id: "rsvp_1", displayName: "Ada", registeredAt: "2030-01-01T00:00:00.000Z", email: "private@example.test" }).success).toBe(false);
  });

  it("rejects caller-supplied organisation IDs and unknown query parameters", () => {
    expect(collectionQuerySchema.safeParse({ organisationId: "other-org" }).success).toBe(false);
    expect(emptyQuerySchema.safeParse({ organisationId: "other-org" }).success).toBe(false);
    expect(emptyQuerySchema.safeParse({}).success).toBe(true);
  });

  it("validates attendance filters and the opt-in attendance field", () => {
    expect(participantCollectionQuerySchema.parse({})).toMatchObject({ limit: 50, attendance: "all" });
    expect(participantCollectionQuerySchema.parse({ attendance: "checked_in", include: "attendance" })).toMatchObject({ attendance: "checked_in", include: "attendance" });
    expect(participantCollectionQuerySchema.safeParse({ attendance: "late" }).success).toBe(false);
    expect(participantCollectionQuerySchema.safeParse({ include: "email" }).success).toBe(false);
  });

  it("treats attendance filters as attendance disclosure even without timestamps", () => {
    expect(requestsParticipantAttendance({ attendance: "all" })).toBe(false);
    expect(requestsParticipantAttendance({ attendance: "checked_in" })).toBe(true);
    expect(requestsParticipantAttendance({ attendance: "not_checked_in" })).toBe(true);
    expect(requestsParticipantAttendance({ attendance: "all", include: "attendance" })).toBe(true);
  });

  it("keeps order cursors and timestamp cursors apart", () => {
    const order = encodeOrderCursor(3, "speaker_1");
    expect(decodeOrderCursor(order)).toEqual({ v: 2, order: 3, id: "speaker_1" });
    expect(decodeCursor(order)).toBeNull();
    expect(decodeOrderCursor(encodeCursor(new Date("2030-01-01T00:00:00.000Z"), "item_1"))).toBeNull();
    expect(decodeOrderCursor("not-a-cursor")).toBeNull();
    expect(decodeOrderCursor(Buffer.from(JSON.stringify({ v: 2, order: 1.5, id: "x" })).toString("base64url"))).toBeNull();
  });

  it("lists the new read scopes with a description each", () => {
    for (const scope of ["series:read", "programme:read", "teams:read", "feedback:read"]) expect(apiScopeSchema.safeParse(scope).success).toBe(true);
    for (const scope of ["registrations:read", "participants:contact:read", "participants:answers:read", "checkins:read"]) expect(apiScopeSchema.safeParse(scope).success).toBe(true);
    expect(apiScopeSchema.safeParse("tickets:issue").success).toBe(false);
    expect(Object.keys(API_SCOPE_DESCRIPTIONS).sort()).toEqual([...API_SCOPES].sort());
  });

  it("validates series date and team filters and refuses anything else", () => {
    expect(seriesDatesQuerySchema.parse({})).toMatchObject({ limit: 50 });
    expect(seriesDatesQuerySchema.safeParse({ from: "2030-01-01T00:00:00.000Z", to: "2030-02-01T00:00:00.000Z" }).success).toBe(true);
    expect(seriesDatesQuerySchema.safeParse({ from: "2030-02-01T00:00:00.000Z", to: "2030-01-01T00:00:00.000Z" }).success).toBe(false);
    expect(seriesDatesQuerySchema.safeParse({ from: "tomorrow" }).success).toBe(false);
    expect(seriesDatesQuerySchema.safeParse({ organisationId: "other-org" }).success).toBe(false);
    expect(teamCollectionQuerySchema.parse({ status: "CONFIRMED" })).toMatchObject({ status: "CONFIRMED", limit: 50 });
    expect(teamCollectionQuerySchema.safeParse({ status: "MAYBE" }).success).toBe(false);
    expect(teamCollectionQuerySchema.safeParse({ include: "members" }).success).toBe(false);
  });

  it("rejects private fields on the new DTOs", () => {
    const series = { id: "s", title: "S", slug: "s", description: "", recurrenceRule: "RRULE:FREQ=WEEKLY", durationMinutes: 60, timezone: "UTC", capacity: null, status: "DRAFT", privacyType: "PUBLIC", createdAt: "2030-01-01T00:00:00.000Z" };
    expect(seriesDtoSchema.safeParse(series).success).toBe(true);
    expect(seriesDtoSchema.safeParse({ ...series, invites: ["guest@example.test"] }).success).toBe(false);

    const session = { id: "x", title: "T", slug: "t", descriptionHtml: "", type: "Talk", track: { id: "t", name: "Main" }, startDateTime: "2030-01-01T00:00:00.000Z", endDateTime: "2030-01-01T01:00:00.000Z", delayMinutes: 0, effectiveStartDateTime: "2030-01-01T00:00:00.000Z", effectiveEndDateTime: "2030-01-01T01:00:00.000Z", speakerIds: [] };
    expect(sessionDtoSchema.safeParse(session).success).toBe(true);
    expect(sessionDtoSchema.safeParse({ ...session, visibility: "DRAFT" }).success).toBe(false);

    const speaker = { id: "s", name: "N", slug: "n", headline: "", organisation: "", photoUrl: null, bioHtml: "", websiteUrl: null, linkedinUrl: null, xUrl: null, sessionIds: [] };
    expect(speakerDtoSchema.safeParse(speaker).success).toBe(true);
    expect(speakerDtoSchema.safeParse({ ...speaker, email: "speaker@example.test" }).success).toBe(false);

    const team = { id: "t", name: "Team", status: "CONFIRMED", memberCount: 3, lookingForMembers: false, createdAt: "2030-01-01T00:00:00.000Z" };
    expect(teamDtoSchema.safeParse(team).success).toBe(true);
    for (const leak of ["joinToken", "manageTokenHash", "leaderRsvpId", "members"]) expect(teamDtoSchema.safeParse({ ...team, [leak]: "x" }).success).toBe(false);

    const question = { key: "q", label: "Q", type: "TEXTAREA", answered: 2, choices: null, numeric: null };
    expect(feedbackQuestionDtoSchema.safeParse(question).success).toBe(true);
    expect(feedbackQuestionDtoSchema.safeParse({ ...question, recent: ["a written answer"] }).success).toBe(false);
  });
});
