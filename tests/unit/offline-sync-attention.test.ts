import { describe, expect, it } from "vitest";
import { offlineSyncAttentionMessage } from "@/lib/offline-checkin.client";

/*
 * The web desk's message after an offline sync (components/checkin/EventCheckInClient.tsx):
 * every reason is shown, never a bare count, and items over the sync
 * allowance are left to the next sync.
 */

const WAIT = "Too many check-ins to sync at once.";
const UNDONE = "This check-in was undone after it was scanned offline, so it wasn't applied. Check the guest in again if they are here.";
const names = new Map([["rsvp_1", "Ada Lovelace"]]);

describe("offline sync attention message", () => {
  it("names the guest and gives the reason for one item", () => {
    expect(offlineSyncAttentionMessage([{ rsvpId: "rsvp_1", error: UNDONE }], names, WAIT)).toBe(`Ada Lovelace: ${UNDONE}`);
    expect(offlineSyncAttentionMessage([{ rsvpId: "rsvp_9", error: UNDONE }], names, WAIT)).toBe(`1 check-in needs attention. ${UNDONE}`);
  });

  it("lists each reason once with how many items have it", () => {
    const message = offlineSyncAttentionMessage([
      { rsvpId: "rsvp_1", error: UNDONE },
      { rsvpId: "rsvp_2", error: UNDONE },
      { rsvpId: "rsvp_3", error: "Guest is on the waitlist." },
      { rsvpId: "rsvp_4", error: WAIT },
    ], names, WAIT);
    expect(message).toBe(`3 check-ins need attention. ${UNDONE} (2) Guest is on the waitlist.`);
  });

  it("says nothing when only items over the allowance are left", () => {
    expect(offlineSyncAttentionMessage([{ rsvpId: "rsvp_1", error: WAIT }], names, WAIT)).toBeNull();
    expect(offlineSyncAttentionMessage([], names, WAIT)).toBeNull();
  });
});
