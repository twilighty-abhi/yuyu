import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";

vi.mock("@/lib/db", () => ({ prisma: {} }));

import {
  SCAN_CODE_PREFIX,
  generatePassManageToken,
  generateScanCode,
  generateViewToken,
  groupPagePath,
  hashPassManageToken,
  isPassTokenShape,
  isScanCodeShape,
  passManagePath,
  passViewPath,
} from "@/lib/passTokens";
import { activitiesWithoutMainEntry, groupDateOf } from "@/lib/core/groupPasses";
import { BULK_OUTBOX_KINDS, OUTBOX_KINDS_ADDED_AFTER_1_0, enqueueGroupBooking } from "@/lib/outbox";

/* Event-group pass secrets and the date rule behind "activities need main entry" (docs/EVENT_GROUPS.md). */

describe("pass secrets", () => {
  it("generates distinct, well-formed scan codes, view tokens and manage tokens", () => {
    const scans = new Set(Array.from({ length: 200 }, generateScanCode));
    const views = new Set(Array.from({ length: 200 }, generateViewToken));
    expect(scans.size).toBe(200);
    expect(views.size).toBe(200);
    for (const code of scans) {
      expect(code.startsWith(SCAN_CODE_PREFIX)).toBe(true);
      expect(isScanCodeShape(code)).toBe(true);
      expect(isPassTokenShape(code)).toBe(false);
      // At least 128 random bits after the prefix (base64url: 6 bits a character).
      expect((code.length - SCAN_CODE_PREFIX.length) * 6).toBeGreaterThanOrEqual(128);
    }
    for (const token of views) {
      expect(isPassTokenShape(token)).toBe(true);
      expect(isScanCodeShape(token)).toBe(false);
    }
  });

  it("stores only the SHA-256 digest of a manage token", () => {
    const { raw, hash } = generatePassManageToken();
    expect(isPassTokenShape(raw)).toBe(true);
    expect(hash).toBe(createHash("sha256").update(raw, "utf8").digest("hex"));
    expect(hashPassManageToken(raw)).toBe(hash);
    expect(hash).not.toContain(raw);
    expect(generatePassManageToken().raw).not.toBe(raw);
  });

  it("rejects malformed values before any lookup", () => {
    for (const value of [undefined, null, 42, "", "yyp_short", "yyp_" + "a".repeat(80), "yyp_bad chars here!!!!!!!!!!!!!!", "x".repeat(39), "x".repeat(65), "has spaces in it and is long enough to pass length", "../../etc/passwd/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]) {
      expect(isScanCodeShape(value)).toBe(false);
      expect(isPassTokenShape(value)).toBe(false);
    }
  });

  it("builds encoded paths", () => {
    expect(passViewPath("abc")).toBe("/pass/abc");
    expect(passManagePath("abc")).toBe("/pass/manage/abc");
    expect(groupPagePath("my org", "day/one")).toBe("/my%20org/g/day%2Fone");
  });
});

describe("group dates", () => {
  it("reads an event's start date in the group's time zone", () => {
    expect(groupDateOf("2035-03-01T19:00:00.000Z", "Asia/Kolkata")).toBe("2035-03-02");
    expect(groupDateOf("2035-03-01T19:00:00.000Z", "UTC")).toBe("2035-03-01");
    expect(groupDateOf(new Date("2035-03-02T03:00:00.000Z"), "America/Los_Angeles")).toBe("2035-03-01");
  });

  it("finds activities without a main entry on the same local date", () => {
    const main = { id: "main", title: "Day two", role: "MAIN_ENTRY" as const, startDateTime: "2035-03-01T19:00:00.000Z" };
    const sameLocalDay = { id: "a", title: "Morning workshop", role: "ACTIVITY" as const, startDateTime: "2035-03-02T05:00:00.000Z" };
    const sameUtcDay = { id: "b", title: "Late talk", role: "ACTIVITY" as const, startDateTime: "2035-03-01T17:00:00.000Z" };
    expect(activitiesWithoutMainEntry([main, sameLocalDay, sameUtcDay], [], "Asia/Kolkata")).toEqual(["Late talk"]);
    expect(activitiesWithoutMainEntry([main, sameLocalDay, sameUtcDay], [], "UTC")).toEqual(["Morning workshop"]);
    expect(activitiesWithoutMainEntry([sameLocalDay], [], "Asia/Kolkata")).toEqual(["Morning workshop"]);
    expect(activitiesWithoutMainEntry([sameLocalDay], [{ startDateTime: new Date(main.startDateTime) }], "Asia/Kolkata")).toEqual([]);
    expect(activitiesWithoutMainEntry([main], [], "UTC")).toEqual([]);
    expect(activitiesWithoutMainEntry([], [], "UTC")).toEqual([]);
  });
});

describe("group booking email", () => {
  it("is a transactional kind that the next release requeues once", () => {
    expect(OUTBOX_KINDS_ADDED_AFTER_1_0).toContain("group-booking");
    expect(BULK_OUTBOX_KINDS).not.toContain("group-booking");
  });

  it("queues one message with the booking id and raw manage token", async () => {
    const create = vi.fn().mockResolvedValue({ id: "msg_1" });
    const payload = { to: "contact@example.test", bookingId: "booking_1", manageToken: "m".repeat(43), reason: "booked" as const };
    await enqueueGroupBooking({ outboxMessage: { create }, passBooking: { findUnique: async () => null } } as never, payload);
    expect(create).toHaveBeenCalledWith({ data: { kind: "group-booking", payload, organisationId: null } });
  });
});
