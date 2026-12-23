import { describe, expect, it } from "vitest";
import { funnelStorageKey, funnelTransition, parseFunnelState, type FunnelAction, type FunnelMessage, type FunnelState } from "@/components/analytics/formFunnel";
import { formEventBodySchema } from "@/lib/formAnalytics/normalize";

/** Runs actions from an empty tab and returns every message sent and the final state. */
function run(actions: FunnelAction[], start: FunnelState = {}) {
  let state = start;
  const sent: FunnelMessage[] = [];
  for (const action of actions) {
    const next = funnelTransition(state, action);
    state = next.state;
    sent.push(...next.send);
  }
  return { state, sent };
}

const leave = (l?: string, x?: string): FunnelAction => ({ type: "leave", refs: { l, x } });

describe("the registration form tracker", () => {
  it("sends open once per tab and day, and start only on an answer", () => {
    const { sent } = run([{ type: "open" }, { type: "open" }, { type: "touch", wrapperKey: "__name", furthest: true }, { type: "start" }, { type: "start" }]);
    expect(sent).toEqual([{ k: "open" }, { k: "start" }]);
  });

  it("sends nothing when the tab leaves before starting (opening and focusing are not starting)", () => {
    expect(run([{ type: "open" }, { type: "touch", wrapperKey: "__name", furthest: true }, leave("b:name", "b:name")]).sent).toEqual([{ k: "open" }]);
  });

  it("reports leaving once, replaces it when the tab got further, and withdraws it on registering", () => {
    const { sent, state } = run([
      { type: "open" },
      { type: "start" },
      leave("b:name", "b:name"),
      // visibilitychange and pagehide both fire on a tab close: the second sends nothing.
      leave("b:name", "b:name"),
      leave("q:dietary", "q:dietary"),
      { type: "registered" },
      leave("q:dietary", "q:dietary"),
      { type: "open" },
      { type: "blocked", refs: ["q:x"] },
    ]);
    expect(sent).toEqual([
      { k: "open" },
      { k: "start" },
      { k: "abandon", l: "b:name", x: "b:name" },
      { k: "abandon", l: "q:dietary", x: "q:dietary", p: { l: "b:name", x: "b:name" } },
      { k: "resume", p: { l: "q:dietary", x: "q:dietary" } },
    ]);
    expect(state.d).toBe(1);
    expect(state.a).toBeUndefined();
  });

  it("registering without an earlier report sends nothing", () => {
    expect(run([{ type: "open" }, { type: "start" }, { type: "registered" }]).sent).toEqual([{ k: "open" }, { k: "start" }]);
  });

  it("names each question that needed a fix once, and counts the tab's first block only", () => {
    const { sent } = run([
      { type: "blocked", refs: ["b:name", "q:dietary", "b:name"] },
      { type: "blocked", refs: ["q:dietary"] },
      { type: "blocked", refs: ["q:dietary", "b:email"] },
    ]);
    expect(sent).toEqual([
      { k: "blocked", v: ["b:name", "q:dietary"], n: true },
      { k: "blocked", v: ["b:email"] },
    ]);
    expect(run([{ type: "blocked", refs: [] }]).sent).toEqual([{ k: "blocked", v: [], n: true }]);
    expect(run([{ type: "blocked", refs: Array.from({ length: 30 }, (_, i) => `q:k${i}`) }]).sent[0]).toMatchObject({ v: expect.any(Array) });
    expect((run([{ type: "blocked", refs: Array.from({ length: 30 }, (_, i) => `q:k${i}`) }]).sent[0] as { v: string[] }).v).toHaveLength(20);
  });

  it("remembers the last and the furthest question touched", () => {
    const { state } = run([
      { type: "touch", wrapperKey: "__name", furthest: true },
      { type: "touch", wrapperKey: "dietary", furthest: true },
      { type: "touch", wrapperKey: "__name", furthest: false },
    ]);
    expect(state.t).toEqual({ l: "__name", x: "dietary" });
  });

  it("keeps a separate state per event and UTC day", () => {
    expect(funnelStorageKey("evt", "2027-01-10")).toBe("yy-form:evt:2027-01-10");
    expect(funnelStorageKey("evt", "2027-01-11")).not.toBe(funnelStorageKey("evt", "2027-01-10"));
    expect(parseFunnelState("not json")).toEqual({});
    expect(parseFunnelState("[1]")).toEqual({});
    expect(parseFunnelState(null)).toEqual({});
  });

  // The tracker is never given a value (useFormFunnel reads only data-question-key
  // attributes); every message it can produce is a step and references, and passes the strict body schema.
  it("only ever sends step names and question references, never typed text", () => {
    const typed = ["Ada Lovelace", "ada@example.com", "+44 20 7946 0000", "Peanut allergy; carries an EpiPen", "<script>alert(1)</script>"];
    for (let round = 0; round < 50; round += 1) {
      const actions: FunnelAction[] = [];
      for (let step = 0; step < 12; step += 1) {
        const pick = (round * 7 + step * 3) % 6;
        if (pick === 0) actions.push({ type: "open" });
        if (pick === 1) actions.push({ type: "start" });
        if (pick === 2) actions.push({ type: "touch", wrapperKey: step % 2 ? "dietary" : "__email", furthest: step % 3 === 0 });
        if (pick === 3) actions.push({ type: "blocked", refs: ["q:dietary", step % 2 ? "b:email" : "b:name"] });
        if (pick === 4) actions.push(leave(step % 2 ? "q:dietary" : undefined, "b:email"));
        if (pick === 5) actions.push(round % 5 === 0 ? { type: "registered" } : { type: "touch", wrapperKey: "__name", furthest: false });
      }
      const { sent, state } = run(actions);
      for (const message of sent) {
        const json = JSON.stringify(message);
        for (const value of typed) expect(json).not.toContain(value);
        expect(Object.keys(message).every((key) => ["k", "l", "x", "p", "v", "n"].includes(key))).toBe(true);
        expect(formEventBodySchema.safeParse({ e: "ckabcdefghijklmnopqrst", ...message }).success).toBe(true);
      }
      for (const value of typed) expect(JSON.stringify(state)).not.toContain(value);
    }
  });
});
