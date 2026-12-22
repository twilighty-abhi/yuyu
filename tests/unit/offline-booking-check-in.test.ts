import { describe, expect, it } from "vitest";
import { offlineBookingKey } from "@/lib/offlineBookingKey";
import {
  isQueuedOffline,
  markOfflineCheckIn,
  offlineBookingCompanions,
  offlineSyncEntries,
  planOfflineBookingCheckIn,
  OFFLINE_ROSTER_VERSION,
  type OfflineAttendee,
  type OfflineRoster,
  type PendingOfflineCheckIn,
} from "@/lib/offline-checkin.client";

/* "Check in all" offline (docs/EVENT_GROUPS.md, "Check in a whole booking"). */

const row = (rsvpId: string, overrides: Partial<OfflineAttendee> = {}): OfflineAttendee => ({
  rsvpId,
  ticketToken: `ticket-${rsvpId}`,
  displayName: rsvpId.toUpperCase(),
  email: "contact@example.test",
  status: "CONFIRMED",
  checkedInAt: null,
  ...overrides,
});

const roster = (rows: OfflineAttendee[], extra: Partial<OfflineRoster> = {}): OfflineRoster => ({
  eventId: "event_1",
  generatedAt: "2031-03-06T08:00:00.000Z",
  expiresAt: "2031-03-07T08:00:00.000Z",
  version: OFFLINE_ROSTER_VERSION,
  rows,
  ...extra,
});

describe("offline booking key", () => {
  it("is stable, opaque and different per event and booking", () => {
    const key = offlineBookingKey("event_1", "booking_1");
    expect(key).toBe(offlineBookingKey("event_1", "booking_1"));
    expect(key).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(key).not.toContain("booking_1");
    expect(offlineBookingKey("event_2", "booking_1")).not.toBe(key);
    expect(offlineBookingKey("event_1", "booking_2")).not.toBe(key);
  });

  it("is a newer roster version than the per-day rosters", () => {
    expect(OFFLINE_ROSTER_VERSION).toBeGreaterThanOrEqual(4);
  });
});

describe("offline booking companions", () => {
  const ann = row("ann", { bookingKey: "k1" });
  const bo = row("bo", { bookingKey: "k1", checkedInAt: "2031-03-06T09:00:00.000Z" });
  const cy = row("cy", { bookingKey: "k1", status: "WAITLISTED" });
  const stranger = row("dee", { bookingKey: "k2" });
  const plain = row("eve");

  it("lists the others with the same key, with their state", () => {
    expect(offlineBookingCompanions(roster([ann, bo, cy, stranger, plain]), ann, null)).toEqual([
      { rsvpId: "bo", displayName: "BO", status: "CONFIRMED", alreadyCheckedIn: true },
      { rsvpId: "cy", displayName: "CY", status: "WAITLISTED", alreadyCheckedIn: false },
    ]);
    // No email or token reaches the list.
    expect(JSON.stringify(offlineBookingCompanions(roster([ann, bo, cy]), ann, null))).not.toMatch(/@|ticket-/);
  });

  it("is empty for ordinary registrations and rosters saved before booking keys", () => {
    expect(offlineBookingCompanions(roster([ann, bo, plain]), plain, null)).toEqual([]);
    const old = roster([row("ann"), row("bo")], { version: 3 });
    expect(offlineBookingCompanions(old, old.rows[0]!, null)).toEqual([]);
  });

  it("uses the day's check-ins on per-day rosters", () => {
    const daily = [row("ann", { bookingKey: "k" }), row("bo", { bookingKey: "k", dayCheckIns: { "2031-03-06": "2031-03-06T09:00:00.000Z" } })];
    expect(offlineBookingCompanions(roster(daily), daily[0]!, "2031-03-06")[0]!.alreadyCheckedIn).toBe(true);
    expect(offlineBookingCompanions(roster(daily), daily[0]!, "2031-03-07")[0]!.alreadyCheckedIn).toBe(false);
  });
});

describe("planning Check in all offline", () => {
  it("queues confirmed people, reports those already in or queued, and skips anyone not confirmed", () => {
    const rows = [
      row("ann", { bookingKey: "k" }),
      row("bo", { bookingKey: "k", checkedInAt: "2031-03-06T09:00:00.000Z" }),
      row("cy", { bookingKey: "k", status: "WAITLISTED" }),
      row("dee", { bookingKey: "k" }),
      row("fay", { bookingKey: "k" }),
      row("other", { bookingKey: "x" }),
    ];
    const queue: PendingOfflineCheckIn[] = [{ id: "q1", eventId: "event_1", rsvpId: "fay", checkedInAt: "2031-03-06T09:05:00.000Z", force: false }];
    const plan = planOfflineBookingCheckIn(roster(rows), rows[3]!, queue, null);
    expect(plan.map((entry) => [entry.attendee.rsvpId, entry.outcome])).toEqual([
      ["dee", "queue"],
      ["ann", "queue"],
      ["bo", "already"],
      ["cy", "skipped"],
      ["fay", "already"],
    ]);
    expect(plan.find((entry) => entry.outcome === "skipped")!.reason).toMatch(/waitlist/i);
  });

  it("queues each person as an ordinary offline check-in for the day, never forced", () => {
    const rows = [row("ann", { bookingKey: "k" }), row("bo", { bookingKey: "k" })];
    let current = roster(rows);
    const queue: PendingOfflineCheckIn[] = [];
    for (const entry of planOfflineBookingCheckIn(current, rows[0]!, queue, "2031-03-06")) {
      if (entry.outcome !== "queue") continue;
      const at = "2031-03-06T09:00:00.000Z";
      current = markOfflineCheckIn(current, entry.attendee.rsvpId, at, "2031-03-06");
      queue.push({ id: `q-${entry.attendee.rsvpId}`, eventId: "event_1", rsvpId: entry.attendee.rsvpId, checkedInAt: at, force: false, day: "2031-03-06" });
    }
    expect(offlineSyncEntries(queue)).toEqual([
      { rsvpId: "ann", clientMutationId: "q-ann", checkedInAt: "2031-03-06T09:00:00.000Z", force: false, day: "2031-03-06" },
      { rsvpId: "bo", clientMutationId: "q-bo", checkedInAt: "2031-03-06T09:00:00.000Z", force: false, day: "2031-03-06" },
    ]);
    expect(isQueuedOffline(queue, "bo", "2031-03-06")).toBe(true);
    // A second Check in all on the same day queues nobody.
    expect(planOfflineBookingCheckIn(current, rows[1]!, queue, "2031-03-06").every((entry) => entry.outcome === "already")).toBe(true);
    // The next day everyone can be queued again.
    expect(planOfflineBookingCheckIn(current, rows[1]!, [], "2031-03-07").every((entry) => entry.outcome === "queue")).toBe(true);
  });
});
