import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { load } from "js-yaml";
import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";
import { describe, expect, it } from "vitest";
import type { z } from "@/lib/zod";
import * as dto from "@/lib/api/v1/schemas";
import { API_SCOPES } from "@/lib/api/v1/scopes";

/*
 * Keeps docs/api-v1.openapi.yaml, docs/api-v1-fixtures/ and the strict
 * response schemas the machine API routes parse with (lib/api/v1/schemas.ts)
 * from drifting, the same way mobile-api-contract does for /api/mobile/v1.
 */

const root = resolve(import.meta.dirname, "../..");
type Schema = Record<string, unknown>;
type Operation = { description?: string; responses?: Record<string, unknown> };
const spec = load(readFileSync(join(root, "docs/api-v1.openapi.yaml"), "utf8")) as {
  paths: Record<string, Record<string, Operation>>;
  components: { schemas: Record<string, Schema> };
};
const METHODS = ["get", "post", "patch", "put", "delete"];

const fixtures: Array<[file: string, component: string, zod: z.ZodType]> = [
  ["events.json", "EventListResponse", dto.eventsResponseSchema],
  ["event.json", "EventResponse", dto.eventResponseSchema],
  ["participants.json", "ParticipantListResponse", dto.participantsResponseSchema],
  ["sessions.json", "SessionListResponse", dto.sessionsResponseSchema],
  ["speakers.json", "SpeakerListResponse", dto.speakersResponseSchema],
  ["teams.json", "TeamListResponse", dto.teamsResponseSchema],
  ["feedback.json", "FeedbackSummaryResponse", dto.feedbackResponseSchema],
  ["feedback-no-form.json", "FeedbackSummaryResponse", dto.feedbackResponseSchema],
  ["series-list.json", "SeriesListResponse", dto.seriesListResponseSchema],
  ["series.json", "SeriesResponse", dto.seriesResponseSchema],
  ["series-dates.json", "SeriesDateListResponse", dto.seriesDatesResponseSchema],
  ["registrations.json", "RegistrationListResponse", dto.registrationsResponseSchema],
  ["registration.json", "RegistrationResponse", dto.registrationResponseSchema],
  ["registration-fields.json", "RegistrationFieldListResponse", dto.registrationFieldsResponseSchema],
  ["check-ins.json", "CheckInChangeListResponse", dto.checkInChangesResponseSchema],
  ["error.json", "ErrorEnvelope", dto.errorEnvelopeSchema],
];

const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
ajv.addSchema({ $id: "openapi", components: spec.components } as Schema);

function fixture(file: string) {
  return JSON.parse(readFileSync(join(root, "docs/api-v1-fixtures", file), "utf8")) as Record<string, unknown>;
}

function validates(component: string, value: unknown) {
  const check = ajv.compile({ $ref: `openapi#/components/schemas/${component}` });
  return check(value) ? [] : check.errors;
}

describe("machine API contract", () => {
  it("covers every fixture file", () => {
    const files = readdirSync(join(root, "docs/api-v1-fixtures")).filter((file) => file.endsWith(".json")).sort();
    expect(files).toEqual(fixtures.map(([file]) => file).sort());
  });

  it.each(fixtures)("%s matches the OpenAPI schema and the route's Zod schema", (file, component, zod) => {
    const value = fixture(file);
    expect(validates(component, value)).toEqual([]);
    const parsed = zod.safeParse(value);
    expect(parsed.success ? [] : parsed.error.issues).toEqual([]);
  });

  it("rejects unknown and missing fields in both the spec and the Zod schemas", () => {
    const events = fixture("events.json") as { data: Array<Record<string, unknown>> };
    events.data[0]!.organisationId = "must-not-leak";
    expect(validates("EventListResponse", events)).not.toEqual([]);
    expect(dto.eventsResponseSchema.safeParse(events).success).toBe(false);

    const speakers = fixture("speakers.json") as { data: Array<Record<string, unknown>> };
    speakers.data[0]!.email = "speaker@example.test";
    expect(validates("SpeakerListResponse", speakers)).not.toEqual([]);
    expect(dto.speakersResponseSchema.safeParse(speakers).success).toBe(false);

    const teams = fixture("teams.json") as { data: Array<Record<string, unknown>> };
    teams.data[0]!.joinToken = "leak";
    expect(validates("TeamListResponse", teams)).not.toEqual([]);
    expect(dto.teamsResponseSchema.safeParse(teams).success).toBe(false);

    const feedback = fixture("feedback.json") as { data: { questions: Array<Record<string, unknown>> } };
    feedback.data.questions[4]!.answers = ["a written answer"];
    expect(validates("FeedbackSummaryResponse", feedback)).not.toEqual([]);
    expect(dto.feedbackResponseSchema.safeParse(feedback).success).toBe(false);

    const registrations = fixture("registrations.json") as { data: Array<Record<string, unknown>> };
    registrations.data[0]!.checkInToken = "leak";
    expect(validates("RegistrationListResponse", registrations)).not.toEqual([]);
    expect(dto.registrationsResponseSchema.safeParse(registrations).success).toBe(false);

    const withUserId = fixture("registration.json") as { data: Record<string, unknown> };
    withUserId.data.userId = "user-id";
    expect(validates("RegistrationResponse", withUserId)).not.toEqual([]);
    expect(dto.registrationResponseSchema.safeParse(withUserId).success).toBe(false);

    const contact = fixture("registrations.json") as { data: Array<{ contact: Record<string, unknown> }> };
    contact.data[0]!.contact.guardianConsentAt = "2030-01-01T00:00:00.000Z";
    expect(validates("RegistrationListResponse", contact)).not.toEqual([]);
    expect(dto.registrationsResponseSchema.safeParse(contact).success).toBe(false);

    const changes = fixture("check-ins.json") as { data: Array<Record<string, unknown>>; pagination: Record<string, unknown> };
    changes.data[0]!.actorUserId = "staff-user";
    expect(validates("CheckInChangeListResponse", changes)).not.toEqual([]);
    expect(dto.checkInChangesResponseSchema.safeParse(changes).success).toBe(false);
    const noCursor = fixture("check-ins.json") as { pagination: Record<string, unknown> };
    noCursor.pagination.nextCursor = null;
    expect(validates("CheckInChangeListResponse", noCursor)).not.toEqual([]);
    expect(dto.checkInChangesResponseSchema.safeParse(noCursor).success).toBe(false);

    const event = fixture("event.json") as { data: Record<string, unknown> };
    delete event.data.eventGroup;
    expect(validates("EventResponse", event)).not.toEqual([]);
    expect(dto.eventResponseSchema.safeParse(event).success).toBe(false);
  });

  it("every $ref resolves", () => {
    const refs: string[] = [];
    const collect = (node: unknown) => {
      if (Array.isArray(node)) node.forEach(collect);
      else if (node && typeof node === "object") {
        for (const [key, value] of Object.entries(node)) {
          if (key === "$ref" && typeof value === "string") refs.push(value);
          else collect(value);
        }
      }
    };
    collect(spec);
    expect(refs.length).toBeGreaterThan(0);
    const missing = refs.filter((ref) => {
      let node: unknown = spec;
      for (const part of ref.replace(/^#\//, "").split("/")) node = node && typeof node === "object" ? (node as Record<string, unknown>)[part] : undefined;
      return node === undefined;
    });
    expect(missing).toEqual([]);
  });

  it("gives every operation a default error response and names a known scope", () => {
    const operations = Object.entries(spec.paths).flatMap(([path, item]) =>
      Object.entries(item).filter(([method]) => METHODS.includes(method)).map(([method, operation]) => ({ id: `${method.toUpperCase()} ${path}`, operation })));
    expect(operations.filter(({ operation }) => !operation.responses?.default).map(({ id }) => id)).toEqual([]);
    const unscoped = operations.filter(({ operation }) => !API_SCOPES.some((scope) => operation.description?.includes(`\`${scope}\``)));
    expect(unscoped.map(({ id }) => id)).toEqual([]);
  });

  it("documents exactly the implemented /api/v1 routes and methods", () => {
    const routeDir = join(root, "app/api/v1");
    const implemented = new Map<string, string[]>();
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) walk(full);
        else if (entry === "route.ts") {
          const path = `/api/v1/${relative(routeDir, dir)}`.replace(/\/$/, "").replace(/\[([^\]]+)\]/g, "{$1}");
          const methods = [...readFileSync(full, "utf8").matchAll(/export const (GET|POST|PATCH|PUT|DELETE)\b/g)].map((match) => match[1]!.toLowerCase()).sort();
          implemented.set(path, methods);
        }
      }
    };
    walk(routeDir);
    const documented = new Map(
      Object.entries(spec.paths).map(([path, item]) => [path, Object.keys(item).filter((key) => METHODS.includes(key)).sort()]),
    );
    expect(Object.fromEntries(documented)).toEqual(Object.fromEntries(implemented));
  });

  it("documents every error code", () => {
    const envelope = spec.components.schemas.ErrorEnvelope as { properties: { error: { properties: { code: { enum: string[] } } } } };
    expect([...envelope.properties.error.properties.code.enum].sort()).toEqual([...dto.API_ERROR_CODES].sort());
  });

  const parity: Array<[component: string, zod: z.ZodObject]> = [
    ["Event", dto.eventDtoSchema],
    ["Participant", dto.participantDtoSchema],
    ["Session", dto.sessionDtoSchema],
    ["Speaker", dto.speakerDtoSchema],
    ["Team", dto.teamDtoSchema],
    ["FeedbackQuestion", dto.feedbackQuestionDtoSchema],
    ["FeedbackSummary", dto.feedbackSummaryDtoSchema],
    ["Series", dto.seriesDtoSchema],
    ["SeriesDate", dto.seriesDateDtoSchema],
    ["Registration", dto.registrationDtoSchema],
    ["RegistrationContact", dto.registrationContactDtoSchema],
    ["RegistrationField", dto.registrationFieldDtoSchema],
    ["CheckInChange", dto.checkInChangeDtoSchema],
  ];

  it.each(parity)("OpenAPI %s has the same fields as the Zod schema", (component, zod) => {
    const schema = spec.components.schemas[component] as { properties: object; required: string[] };
    expect(Object.keys(schema.properties).sort()).toEqual(Object.keys(zod.shape).sort());
    const requiredInZod = Object.entries(zod.shape).filter(([, field]) => !(field as z.ZodType).safeParse(undefined).success).map(([key]) => key).sort();
    expect([...schema.required].sort()).toEqual(requiredInZod);
  });
});
