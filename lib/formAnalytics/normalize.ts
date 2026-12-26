import { z } from "@/lib/zod";

/*
 * Pure rules for counting how the registration form is used (docs/FEATURES.md,
 * "Registration form"). Free of Prisma, Redis and React so they can be
 * unit-tested and shared with the browser tracker.
 *
 * What a browser may tell us is deliberately small: the event id, which step
 * of the form it reached, and for some steps one or two question references
 * ("q:<question key>" or "b:<built-in code>"). Never an answer, a keystroke,
 * a timing, a page address or anything that identifies a person.
 */

/** The counters of one event-day (EventFormDailyStat columns). */
export const FORM_STEPS = [
  "opened",
  "started",
  "blocked",
  "submitted",
  "registered",
  "mobileRegistered",
  "existing",
  "refusedClosed",
  "refusedInvalid",
  "refusedLimited",
  "refusedOther",
  "abandoned",
] as const;
export type FormStep = (typeof FORM_STEPS)[number];
export type FormCounts = Record<FormStep, number>;

export function emptyFormCounts(): FormCounts {
  return Object.fromEntries(FORM_STEPS.map((step) => [step, 0])) as FormCounts;
}

/** Built-in parts of the form that have no question key. Stored as "@" + code. */
export const FORM_BUILTINS = ["name", "email", "team", "teamName", "seeker", "children", "consent", "events", "minor", "guardian", "phone"] as const;
export type FormBuiltin = (typeof FORM_BUILTINS)[number];
const BUILTIN_SET: ReadonlySet<string> = new Set(FORM_BUILTINS);

/** Where questions beyond the per-day cap are added up. */
export const OTHER_FIELD_KEY = "@other";
/** Question keys kept per event and day; later ones are added to OTHER_FIELD_KEY. */
export const MAX_FIELD_KEYS_PER_DAY = 250;
/** Questions one "needed a fix" report may name (the first ones on the form). */
export const MAX_BLOCKED_REFS = 20;
/** Largest accepted body of POST /api/form-events. */
export const FORM_EVENT_MAX_BYTES = 1_024;

/** "q:<question key>" (app/actions/registration-form.ts key rule) or "b:<built-in code>". */
export const FIELD_REF = /^(q:[A-Za-z0-9_]{1,64}|b:[A-Za-z]{1,24})$/;
const ref = z.string().max(70).regex(FIELD_REF);
const eventId = z.string().regex(/^[a-z0-9]{20,40}$/);
/** An event group's id: the same cuid shape as an event id. */
const groupId = eventId;
const touched = z.object({ l: ref.optional(), x: ref.optional() }).strict();
export type TouchedRefs = z.infer<typeof touched>;

/**
 * The body of `POST /api/form-events`: one step of one browser tab's use of
 * an event's registration form. `k` is the step:
 * - `open`: the form was shown; `start`: first answer given or choice made;
 * - `blocked`: Register was pressed and the form's own checks named the
 *   questions in `v`; `n` marks the tab's first such report (only that one
 *   adds to the step count, later ones only add newly named questions);
 * - `abandon`: the tab left after starting, `l` the last and `x` the furthest
 *   question touched; with `p` it replaces the tab's earlier report `p`;
 * - `resume`: the tab registered after all, withdrawing its earlier report `p`.
 */
export const formEventBodySchema = z.discriminatedUnion("k", [
  z.object({ e: eventId, k: z.literal("open") }).strict(),
  z.object({ e: eventId, k: z.literal("start") }).strict(),
  z.object({ e: eventId, k: z.literal("blocked"), v: z.array(ref).max(MAX_BLOCKED_REFS), n: z.literal(true).optional() }).strict(),
  z.object({ e: eventId, k: z.literal("abandon"), l: ref.optional(), x: ref.optional(), p: touched.optional() }).strict(),
  z.object({ e: eventId, k: z.literal("resume"), p: touched }).strict(),
]);
export type FormEventBody = z.infer<typeof formEventBodySchema>;

/**
 * The same steps for an event group's registration form (docs/EVENT_GROUPS.md,
 * "Registration form"): `g` is the group id instead of `e`. Counted in
 * EventGroupFormDailyStat and EventGroupFormFieldDailyStat.
 */
export const groupFormEventBodySchema = z.discriminatedUnion("k", [
  z.object({ g: groupId, k: z.literal("open") }).strict(),
  z.object({ g: groupId, k: z.literal("start") }).strict(),
  z.object({ g: groupId, k: z.literal("blocked"), v: z.array(ref).max(MAX_BLOCKED_REFS), n: z.literal(true).optional() }).strict(),
  z.object({ g: groupId, k: z.literal("abandon"), l: ref.optional(), x: ref.optional(), p: touched.optional() }).strict(),
  z.object({ g: groupId, k: z.literal("resume"), p: touched }).strict(),
]);
export type GroupFormEventBody = z.infer<typeof groupFormEventBodySchema>;

/** One step without its target (the event or group id): what formEventDelta reads. */
export type FormStepBody =
  | { k: "open" }
  | { k: "start" }
  | { k: "blocked"; v: string[]; n?: true }
  | { k: "abandon"; l?: string; x?: string; p?: TouchedRefs }
  | { k: "resume"; p: TouchedRefs };

/**
 * The stored key of a reference, or null when it is not accepted: a question
 * must be on the event's current form, a built-in must be a known code.
 */
export function storedFieldKey(value: string | undefined, liveKeys: ReadonlySet<string>): string | null {
  if (!value || !FIELD_REF.test(value)) return null;
  const name = value.slice(2);
  if (value.startsWith("q:")) return liveKeys.has(name) ? name : null;
  return BUILTIN_SET.has(name) ? `@${name}` : null;
}

/** The fixed code of a built-in wrapper (`data-question-key` set by the form itself). */
export function builtinCode(wrapperKey: string): FormBuiltin | null {
  if (wrapperKey.startsWith("child-")) return "children";
  switch (wrapperKey) {
    // Event group form (components/group-passes/GroupRegistrationForm.tsx).
    case "__events":
      return "events";
    case "__minor":
      return "minor";
    case "__guardianName":
    case "__guardianPhone":
      return "guardian";
    case "__parentPhone":
      return "phone";
    case "__age":
      return "children";
    case "__name":
      return "name";
    case "__email":
      return "email";
    case "__team":
      return "team";
    case "__teamName":
      return "teamName";
    case "__seekerHeadline":
    case "__seekerSkills":
      return "seeker";
    case "__childConsent":
    case "__consent":
      return "consent";
    default:
      return null;
  }
}

/**
 * A `data-question-key` value as a reference. The form's own questions win
 * (an organiser may pick a key such as "__name"); anything else must be a
 * known built-in wrapper. `child`: the wrapper is inside one child's part of
 * an event group form, so every built-in there (the child's name, age or
 * events) is the one shared "b:children", never a per-child reference; a
 * group question asked of the child keeps its question key.
 */
export function wrapperKeyToRef(wrapperKey: string | null | undefined, questionKeys: ReadonlySet<string>, options: { child?: boolean } = {}): string | null {
  if (!wrapperKey) return null;
  if (questionKeys.has(wrapperKey)) return FIELD_REF.test(`q:${wrapperKey}`) ? `q:${wrapperKey}` : null;
  if (options.child) return builtinCode(wrapperKey) || wrapperKey.startsWith("__") ? "b:children" : null;
  const code = builtinCode(wrapperKey);
  return code ? `b:${code}` : null;
}

export type FieldDelta = { l: number; x: number; b: number };
export type FormDelta = { counts: Partial<FormCounts>; fields: Map<string, FieldDelta> };

function addField(fields: Map<string, FieldDelta>, key: string | null, part: keyof FieldDelta, amount: number) {
  if (!key) return;
  const entry = fields.get(key) ?? { l: 0, x: 0, b: 0 };
  entry[part] += amount;
  fields.set(key, entry);
}

/**
 * What one accepted body adds to (or, for a withdrawn report, takes from) an
 * event-day's counters. References that are not on the live form are dropped.
 */
export function formEventDelta(body: FormStepBody, liveKeys: ReadonlySet<string>): FormDelta {
  const fields = new Map<string, FieldDelta>();
  const counts: Partial<FormCounts> = {};
  const stored = (value: string | undefined) => storedFieldKey(value, liveKeys);
  switch (body.k) {
    case "open":
      counts.opened = 1;
      break;
    case "start":
      counts.started = 1;
      break;
    case "blocked":
      if (body.n) counts.blocked = 1;
      for (const key of new Set(body.v.map(stored))) addField(fields, key, "b", 1);
      break;
    case "abandon":
      if (!body.p) counts.abandoned = 1;
      else {
        addField(fields, stored(body.p.l), "l", -1);
        addField(fields, stored(body.p.x), "x", -1);
      }
      addField(fields, stored(body.l), "l", 1);
      addField(fields, stored(body.x), "x", 1);
      break;
    case "resume":
      counts.abandoned = -1;
      addField(fields, stored(body.p.l), "l", -1);
      addField(fields, stored(body.p.x), "x", -1);
      break;
  }
  for (const [key, value] of fields) if (!value.l && !value.x && !value.b) fields.delete(key);
  return { counts, fields };
}

/** How a registration request from a tracked form ended (counted by POST /api/rsvp). */
export type FormOutcome = "registered" | "existing" | "refusedClosed" | "refusedInvalid" | "refusedLimited" | "refusedOther";

/**
 * The event a tracked registration request is for: `funnel: true` from the
 * public event page's form, with the event's address, and never a series
 * date (those pages are not counted). Null for anything else.
 */
export function funnelTarget(body: unknown): { orgSlug: string; eventSlug: string } | null {
  if (typeof body !== "object" || body === null) return null;
  const value = body as { funnel?: unknown; orgSlug?: unknown; eventSlug?: unknown; eventInstanceId?: unknown };
  if (value.funnel !== true || value.eventInstanceId !== undefined) return null;
  if (typeof value.orgSlug !== "string" || typeof value.eventSlug !== "string") return null;
  if (!value.orgSlug || value.orgSlug.length > 200 || !value.eventSlug || value.eventSlug.length > 200) return null;
  return { orgSlug: value.orgSlug, eventSlug: value.eventSlug };
}

/** Field rows of one event-day as they are written: kept keys plus OTHER_FIELD_KEY for the rest. */
export function capFieldKeys(existing: ReadonlySet<string>, incoming: Map<string, FieldDelta>, max = MAX_FIELD_KEYS_PER_DAY): Map<string, FieldDelta> {
  const kept = new Map<string, FieldDelta>();
  let count = existing.size;
  for (const [key, value] of incoming) {
    let target = key;
    if (!existing.has(target) && !kept.has(target)) {
      if (count >= max && target !== OTHER_FIELD_KEY) target = OTHER_FIELD_KEY;
      if (!existing.has(target) && !kept.has(target)) count += 1;
    }
    const entry = kept.get(target) ?? { l: 0, x: 0, b: 0 };
    entry.l += value.l;
    entry.x += value.x;
    entry.b += value.b;
    kept.set(target, entry);
  }
  // Nothing to add and no row to take from: skip it rather than write a row of zeros.
  for (const [key, value] of kept) {
    if (!existing.has(key) && value.l <= 0 && value.x <= 0 && value.b <= 0) kept.delete(key);
  }
  return kept;
}
