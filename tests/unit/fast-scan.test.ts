import { describe, expect, it } from "vitest";
import { FAST_SCAN_REPEAT_MS, FAST_SCAN_TITLES, canUndoFastScan, createRepeatFilter, fastScanCountLabel, fastScanOutcome } from "@/components/checkin/fastScan";

describe("fast scan mode", () => {
  it("names each result, so status never relies on colour alone", () => {
    expect(fastScanOutcome({ ok: true, data: { alreadyCheckedIn: false, walkIn: null } })).toBe("checked-in");
    expect(fastScanOutcome({ ok: true, data: { alreadyCheckedIn: false, walkIn: "added" } })).toBe("added");
    expect(fastScanOutcome({ ok: true, data: { alreadyCheckedIn: false, walkIn: "promoted" } })).toBe("added");
    expect(fastScanOutcome({ ok: true, data: { alreadyCheckedIn: true, walkIn: null } })).toBe("already");
    expect(fastScanOutcome({ ok: false, error: "Full: 20 of 20 places taken.", code: "CAPACITY_FULL" })).toBe("full");
    expect(fastScanOutcome({ ok: false, error: "Not registered for this event.", code: "NOT_REGISTERED" })).toBe("not-registered");
    expect(fastScanOutcome({ ok: false, error: "No matching ticket found." })).toBe("error");
    expect(new Set(Object.values(FAST_SCAN_TITLES)).size).toBe(6);
  });

  it("offers Undo only for a check-in the scan made", () => {
    expect(canUndoFastScan("checked-in")).toBe(true);
    expect(canUndoFastScan("added")).toBe(true);
    for (const outcome of ["already", "full", "not-registered", "error"] as const) expect(canUndoFastScan(outcome)).toBe(false);
  });

  it("ignores the same code for a few seconds, but not other codes", () => {
    const filter = createRepeatFilter();
    expect(filter.seen("code-a", 1_000)).toBe(false);
    expect(filter.seen("code-a", 1_500)).toBe(true);
    expect(filter.seen("code-b", 1_600)).toBe(false);
    expect(filter.seen("code-a", 1_000 + FAST_SCAN_REPEAT_MS)).toBe(false);
    filter.forget("code-b");
    expect(filter.seen("code-b", 1_700)).toBe(false);
  });

  it("shows a live count", () => {
    expect(fastScanCountLabel(18, 20)).toBe("18 of 20 checked in");
    expect(fastScanCountLabel(7, null)).toBe("7 checked in");
  });
});
