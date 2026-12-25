import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ prisma: {} }));

import {
  MAX_BLOCKED_REFS,
  OTHER_FIELD_KEY,
  capFieldKeys,
  emptyFormCounts,
  formEventBodySchema,
  formEventDelta,
  funnelTarget,
  groupFormEventBodySchema,
  storedFieldKey,
  wrapperKeyToRef,
  type FormEventBody,
} from "@/lib/formAnalytics/normalize";
import { memoryStore, parseFieldHash, toSignedInt } from "@/lib/formAnalytics/store";
import { formOutcome, groupFormOutcome } from "@/lib/formAnalytics/record";
import { EMAIL_DUPLICATE, EVENT_NOT_OPEN, SIGNED_IN_DUPLICATE } from "@/lib/rsvpCore";
import { REGISTRATION_BUSY_MESSAGE } from "@/lib/transactionBusy";

const EVENT = "ckabcdefghijklmnopqrst";
const live = new Set(["dietary", "__name", "t_shirt"]);
const parse = (body: unknown) => formEventBodySchema.safeParse(body);

describe("the form event body", () => {
  it("accepts each step with only its own fields", () => {
    expect(parse({ e: EVENT, k: "open" }).success).toBe(true);
    expect(parse({ e: EVENT, k: "start" }).success).toBe(true);
    expect(parse({ e: EVENT, k: "blocked", v: ["q:dietary", "b:email"], n: true }).success).toBe(true);
    expect(parse({ e: EVENT, k: "blocked", v: [] }).success).toBe(true);
    expect(parse({ e: EVENT, k: "abandon", l: "q:dietary", x: "b:children" }).success).toBe(true);
    expect(parse({ e: EVENT, k: "abandon" }).success).toBe(true);
    expect(parse({ e: EVENT, k: "abandon", l: "q:a", p: { l: "q:b" } }).success).toBe(true);
    expect(parse({ e: EVENT, k: "resume", p: {} }).success).toBe(true);
  });

  it("refuses extra fields, unknown steps, long lists and anything that could carry text", () => {
    expect(parse({ e: EVENT, k: "open", v: ["q:a"] }).success).toBe(false);
    expect(parse({ e: EVENT, k: "open", value: "Ada" }).success).toBe(false);
    expect(parse({ e: EVENT, k: "start", path: "/ticket/abc" }).success).toBe(false);
    expect(parse({ e: EVENT, k: "submit" }).success).toBe(false);
    expect(parse({ e: EVENT, k: "resume" }).success).toBe(false);
    expect(parse({ e: EVENT, k: "blocked", v: Array.from({ length: MAX_BLOCKED_REFS + 1 }, (_, i) => `q:k${i}`) }).success).toBe(false);
    expect(parse({ e: EVENT, k: "blocked", v: ["q:has space"] }).success).toBe(false);
    expect(parse({ e: EVENT, k: "blocked", v: ["Ada Lovelace"] }).success).toBe(false);
    expect(parse({ e: EVENT, k: "blocked", v: ["ada@example.com"] }).success).toBe(false);
    expect(parse({ e: EVENT, k: "abandon", l: "q:a\u0000" }).success).toBe(false);
    expect(parse({ e: EVENT, k: "abandon", l: "b:not-a-code" }).success).toBe(false);
    expect(parse({ e: EVENT, k: "abandon", p: { l: "q:a", note: "x" } }).success).toBe(false);
    expect(parse({ e: "Not An Id", k: "open" }).success).toBe(false);
    expect(parse({ e: EVENT, k: "blocked", v: ["q:a"], n: false }).success).toBe(false);
  });
});

describe("question references", () => {
  it("keeps a question only while it is on the live form, and known built-ins", () => {
    expect(storedFieldKey("q:dietary", live)).toBe("dietary");
    expect(storedFieldKey("q:removed_question", live)).toBeNull();
    expect(storedFieldKey("b:email", live)).toBe("@email");
    expect(storedFieldKey("b:unknownPart", live)).toBeNull();
    expect(storedFieldKey(undefined, live)).toBeNull();
    // An organiser's question may be called "__name"; it stays a question.
    expect(storedFieldKey("q:__name", live)).toBe("__name");
  });

  it("maps the form's wrappers to references, questions first", () => {
    const keys = new Set(["dietary", "__name"]);
    expect(wrapperKeyToRef("dietary", keys)).toBe("q:dietary");
    expect(wrapperKeyToRef("__name", keys)).toBe("q:__name");
    expect(wrapperKeyToRef("__name", new Set())).toBe("b:name");
    expect(wrapperKeyToRef("__email", keys)).toBe("b:email");
    expect(wrapperKeyToRef("child-3", keys)).toBe("b:children");
    expect(wrapperKeyToRef("child-k9", keys)).toBe("b:children");
    expect(wrapperKeyToRef("__childConsent", keys)).toBe("b:consent");
    // The event group form's guardian consent wrapper.
    expect(wrapperKeyToRef("__consent", keys)).toBe("b:consent");
    expect(wrapperKeyToRef("__seekerHeadline", keys)).toBe("b:seeker");
    expect(wrapperKeyToRef("__seekerSkills", keys)).toBe("b:seeker");
    expect(wrapperKeyToRef("__team", keys)).toBe("b:team");
    expect(wrapperKeyToRef("__teamName", keys)).toBe("b:teamName");
    expect(wrapperKeyToRef("unknown", keys)).toBeNull();
    expect(wrapperKeyToRef(null, keys)).toBeNull();
  });
});

describe("what one report adds", () => {
  type Body = FormEventBody extends infer T ? (T extends FormEventBody ? Omit<T, "e"> : never) : never;
  const delta = (body: Body) => formEventDelta({ e: EVENT, ...body } as FormEventBody, live);

  it("counts steps, and the tab's first block only once", () => {
    expect(delta({ k: "open" }).counts).toEqual({ opened: 1 });
    expect(delta({ k: "start" }).counts).toEqual({ started: 1 });
    const first = delta({ k: "blocked", v: ["q:dietary", "b:email", "q:dietary", "q:gone"], n: true });
    expect(first.counts).toEqual({ blocked: 1 });
    expect([...first.fields]).toEqual([
      ["dietary", { l: 0, x: 0, b: 1 }],
      ["@email", { l: 0, x: 0, b: 1 }],
    ]);
    expect(delta({ k: "blocked", v: ["q:t_shirt"] }).counts).toEqual({});
  });

  it("adds an abandon once, moves the questions on a replacement and takes it back on resume", () => {
    const left = delta({ k: "abandon", l: "q:dietary", x: "q:t_shirt" });
    expect(left.counts).toEqual({ abandoned: 1 });
    expect(Object.fromEntries(left.fields)).toEqual({ dietary: { l: 1, x: 0, b: 0 }, t_shirt: { l: 0, x: 1, b: 0 } });
    const replaced = delta({ k: "abandon", l: "q:t_shirt", x: "q:t_shirt", p: { l: "q:dietary", x: "q:t_shirt" } });
    expect(replaced.counts).toEqual({});
    expect(Object.fromEntries(replaced.fields)).toEqual({ dietary: { l: -1, x: 0, b: 0 }, t_shirt: { l: 1, x: 0, b: 0 } });
    const resumed = delta({ k: "resume", p: { l: "q:t_shirt", x: "q:t_shirt" } });
    expect(resumed.counts).toEqual({ abandoned: -1 });
    expect(Object.fromEntries(resumed.fields)).toEqual({ t_shirt: { l: -1, x: -1, b: 0 } });
  });
});

describe("the daily key cap", () => {
  it("adds keys beyond the cap to @other and never writes a row of nothing", () => {
    const incoming = new Map([
      ["a", { l: 1, x: 0, b: 0 }],
      ["b", { l: 0, x: 1, b: 0 }],
      ["c", { l: 0, x: 0, b: 2 }],
      ["gone", { l: -1, x: 0, b: 0 }],
    ]);
    const capped = capFieldKeys(new Set(["existing"]), incoming, 2);
    // Past the cap a key is folded into @other, decrements too, so a withdrawal lands where its report did.
    expect(Object.fromEntries(capped)).toEqual({ a: { l: 1, x: 0, b: 0 }, [OTHER_FIELD_KEY]: { l: -1, x: 1, b: 2 } });
    // A decrement for an existing row is kept, so it can be taken back.
    expect(Object.fromEntries(capFieldKeys(new Set(["a"]), new Map([["a", { l: -1, x: 0, b: 0 }]])))).toEqual({ a: { l: -1, x: 0, b: 0 } });
    expect(capFieldKeys(new Set(), new Map([["new", { l: -1, x: -1, b: 0 }]])).size).toBe(0);
  });
});

describe("the in-process counter store", () => {
  it("adds signed deltas, hands each event-day out once, and takes restores back", async () => {
    const store = memoryStore();
    await store.add("2027-01-10", EVENT, { counts: { opened: 1, abandoned: 1 }, fields: new Map([["dietary", { l: 1, x: 1, b: 0 }]]) });
    await store.add("2027-01-10", EVENT, { counts: { abandoned: -1 }, fields: new Map([["dietary", { l: -1, x: 0, b: 0 }]]) });
    await store.add("2027-01-10", EVENT, { counts: {}, fields: new Map() });
    const [pair, ...rest] = await store.take(10);
    expect(rest).toEqual([]);
    expect(pair).toMatchObject({ day: "2027-01-10", eventId: EVENT, counts: { ...emptyFormCounts(), opened: 1 } });
    expect(pair!.fields.get("dietary")).toEqual({ l: 0, x: 1, b: 0 });
    expect(await store.take(10)).toEqual([]);
    await store.restore(pair!);
    expect((await store.take(10))[0]!.counts.opened).toBe(1);
  });

  it("reads Redis field hashes and signed numbers", () => {
    expect(toSignedInt("-2")).toBe(-2);
    expect(toSignedInt("x")).toBe(0);
    expect(Object.fromEntries(parseFieldHash({ "dietary:l": "2", "dietary:b": "1", "@email:x": "-1", junk: "4", "a:z": "1" }))).toEqual({
      dietary: { l: 2, x: 0, b: 1 },
      "@email": { l: 0, x: -1, b: 0 },
    });
  });
});

describe("counting registration requests", () => {
  it("takes the funnel flag only from the event page's own form", () => {
    expect(funnelTarget({ funnel: true, orgSlug: "acme", eventSlug: "launch" })).toEqual({ orgSlug: "acme", eventSlug: "launch" });
    expect(funnelTarget({ orgSlug: "acme", eventSlug: "launch" })).toBeNull();
    expect(funnelTarget({ funnel: "true", orgSlug: "acme", eventSlug: "launch" })).toBeNull();
    expect(funnelTarget({ funnel: true, orgSlug: "acme", eventInstanceId: "x", eventSlug: "launch" })).toBeNull();
    expect(funnelTarget({ funnel: true, orgSlug: "acme" })).toBeNull();
    expect(funnelTarget(null)).toBeNull();
  });

  it("sorts outcomes into registered, already registered and refusal reasons", () => {
    expect(formOutcome({ ok: true, data: { ticketToken: "t" } })).toBe("registered");
    expect(formOutcome({ ok: true, data: { ticketToken: "" } })).toBe("existing");
    expect(formOutcome({ ok: false, error: SIGNED_IN_DUPLICATE })).toBe("existing");
    expect(formOutcome({ ok: false, error: EMAIL_DUPLICATE })).toBe("existing");
    expect(formOutcome({ ok: false, error: EVENT_NOT_OPEN })).toBe("refusedClosed");
    expect(formOutcome({ ok: false, error: "Register through the group.", code: "PASS_REQUIRED" })).toBe("refusedClosed");
    expect(formOutcome({ ok: false, error: "Invalid input.", fieldErrors: { name: ["x"] } })).toBe("refusedInvalid");
    expect(formOutcome({ ok: false, error: "Answer the question." })).toBe("refusedInvalid");
    expect(formOutcome({ ok: false, error: "Could not save your RSVP." })).toBe("refusedOther");
  });
});

describe("the event group form body", () => {
  const GROUP = "ckzyxwvutsrqponmlkjihg";
  const parseGroup = (body: unknown) => groupFormEventBodySchema.safeParse(body);

  it("accepts the same steps with the group id in `g`", () => {
    expect(parseGroup({ g: GROUP, k: "open" }).success).toBe(true);
    expect(parseGroup({ g: GROUP, k: "start" }).success).toBe(true);
    expect(parseGroup({ g: GROUP, k: "blocked", v: ["q:t_shirt", "b:events", "b:children", "b:phone"], n: true }).success).toBe(true);
    expect(parseGroup({ g: GROUP, k: "abandon", l: "b:guardian", x: "b:minor" }).success).toBe(true);
    expect(parseGroup({ g: GROUP, k: "resume", p: { l: "b:events" } }).success).toBe(true);
  });

  it("refuses an event id, both ids, extra fields and anything that could carry text", () => {
    expect(parseGroup({ e: GROUP, k: "open" }).success).toBe(false);
    expect(parseGroup({ g: GROUP, e: GROUP, k: "open" }).success).toBe(false);
    expect(formEventBodySchema.safeParse({ g: GROUP, e: GROUP, k: "open" }).success).toBe(false);
    expect(formEventBodySchema.safeParse({ g: GROUP, k: "open" }).success).toBe(false);
    expect(parseGroup({ g: GROUP, k: "open", name: "Ada" }).success).toBe(false);
    expect(parseGroup({ g: GROUP, k: "blocked", v: ["Ada Lovelace"] }).success).toBe(false);
    expect(parseGroup({ g: GROUP, k: "blocked", v: ["q:child name"] }).success).toBe(false);
    expect(parseGroup({ g: "Not An Id", k: "open" }).success).toBe(false);
    expect(parseGroup({ g: GROUP, k: "resume" }).success).toBe(false);
  });

  it("knows the group form's built-in codes", () => {
    for (const code of ["events", "minor", "guardian", "phone", "children", "consent", "name", "email"]) expect(storedFieldKey(`b:${code}`, live)).toBe(`@${code}`);
    expect(wrapperKeyToRef("__events", new Set())).toBe("b:events");
    expect(wrapperKeyToRef("__minor", new Set())).toBe("b:minor");
    expect(wrapperKeyToRef("__guardianName", new Set())).toBe("b:guardian");
    expect(wrapperKeyToRef("__guardianPhone", new Set())).toBe("b:guardian");
    expect(wrapperKeyToRef("__parentPhone", new Set())).toBe("b:phone");
    expect(wrapperKeyToRef("__age", new Set())).toBe("b:children");
  });

  it("maps every built-in inside a child's part to the one shared b:children, and keeps question keys", () => {
    const keys = new Set(["t_shirt", "__name"]);
    const child = { child: true };
    expect(wrapperKeyToRef("__name", new Set(), child)).toBe("b:children");
    expect(wrapperKeyToRef("__age", keys, child)).toBe("b:children");
    expect(wrapperKeyToRef("__events", keys, child)).toBe("b:children");
    expect(wrapperKeyToRef("child-2", keys, child)).toBe("b:children");
    expect(wrapperKeyToRef("__anythingElse", keys, child)).toBe("b:children");
    // A group question asked of the child keeps its key, never a per-child one.
    expect(wrapperKeyToRef("t_shirt", keys, child)).toBe("q:t_shirt");
    expect(wrapperKeyToRef("__name", keys, child)).toBe("q:__name");
    expect(wrapperKeyToRef("unknown", keys, child)).toBeNull();
    expect(wrapperKeyToRef(null, keys, child)).toBeNull();
  });

  it("adds a group step with the same rules as an event step", () => {
    const body = groupFormEventBodySchema.parse({ g: GROUP, k: "blocked", v: ["b:events", "q:t_shirt", "q:gone"], n: true });
    const delta = formEventDelta(body, live);
    expect(delta.counts).toEqual({ blocked: 1 });
    expect(Object.fromEntries(delta.fields)).toEqual({ "@events": { l: 0, x: 0, b: 1 }, t_shirt: { l: 0, x: 0, b: 1 } });
  });
});

describe("counting event group booking requests", () => {
  it("counts a new booking and an existing one apart, and sorts refusals by reason", () => {
    expect(groupFormOutcome({ ok: true, data: { kind: "created", viewToken: "v", passes: [], waitlisted: [] } })).toBe("registered");
    expect(groupFormOutcome({ ok: true, data: { kind: "existing", linkSent: false } })).toBe("existing");
    expect(groupFormOutcome({ ok: false, error: "Registration for “Robot workshop” has closed." })).toBe("refusedClosed");
    expect(groupFormOutcome({ ok: false, error: "“Open stage” needs no registration: come along and show your pass at the door." })).toBe("refusedClosed");
    expect(groupFormOutcome({ ok: false, error: "One of the chosen events is no longer available. Refresh the page and try again." })).toBe("refusedClosed");
    expect(groupFormOutcome({ ok: false, error: "One of the chosen events is not part of this group. Refresh the page and try again." })).toBe("refusedClosed");
    expect(groupFormOutcome({ ok: false, error: "Event group not found." })).toBe("refusedOther");
    expect(groupFormOutcome({ ok: false, error: REGISTRATION_BUSY_MESSAGE })).toBe("refusedOther");
    expect(groupFormOutcome({ ok: false, error: "Enter a valid email address." })).toBe("refusedInvalid");
    expect(groupFormOutcome({ ok: false, error: "Agree to registering your children before you register." })).toBe("refusedInvalid");
  });
});
