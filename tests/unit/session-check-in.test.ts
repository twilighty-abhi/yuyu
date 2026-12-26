import { describe, expect, it } from "vitest";
import {
  ROOM_LEAD_MINUTES,
  checkInListStationSchema,
  groupSessionListsByRoom,
  nextRoomSession,
  pickRoomSession,
  roomCheckInSchema,
  roomIdleMessage,
  roomSessionWindows,
  sessionCheckInSettingSchema,
  sessionListName,
  type RoomSourceSession,
} from "@/lib/sessionCheckIn";
import { CHECK_IN_LIST_NAME_MAX, CHECK_IN_LIST_SOURCES } from "@/lib/checkInLists";

const at = (time: string) => new Date(`2030-05-01T${time}:00.000Z`);
const ms = (time: string) => at(time).getTime();

function session(id: string, start: string, end: string, extra: Partial<RoomSourceSession> = {}): RoomSourceSession {
  return { id, trackId: "hall", title: `Session ${id}`, startDateTime: at(start), endDateTime: at(end), sortOrder: 0, delayMinutes: 0, ...extra };
}

describe("sessionListName", () => {
  it("keeps a short title and trims spaces", () => {
    expect(sessionListName("  Opening keynote ")).toBe("Opening keynote");
  });

  it("cuts a long title to the list-name limit with an ellipsis", () => {
    const name = sessionListName("A".repeat(200));
    expect(name).toHaveLength(CHECK_IN_LIST_NAME_MAX);
    expect(name.endsWith("…")).toBe(true);
  });

  it("turns control characters into spaces and never returns an empty name", () => {
    expect(sessionListName("Talk\u0007one\nnow")).toBe("Talk one now");
    expect(sessionListName("\u0001\u0002")).toBe("Session");
  });

  it("satisfies the database name shape (trimmed, 1 to 60 characters)", () => {
    for (const title of ["x", " y ", "B".repeat(61), `${"C".repeat(58)}   tail`]) {
      const name = sessionListName(title);
      expect(name).toBe(name.trim());
      expect(name.length).toBeGreaterThanOrEqual(1);
      expect(name.length).toBeLessThanOrEqual(CHECK_IN_LIST_NAME_MAX);
    }
  });
});

describe("roomSessionWindows", () => {
  it("opens a session 15 minutes before its start and closes it at its end", () => {
    const [window] = roomSessionWindows([session("a", "10:00", "11:00")]);
    expect(ROOM_LEAD_MINUTES).toBe(15);
    expect(window).toEqual({ sessionId: "a", trackId: "hall", title: "Session a", start: at("10:00").toISOString(), end: at("11:00").toISOString(), opens: at("09:45").toISOString() });
  });

  it("moves later sessions by an earlier overrun in the same track only, and keeps an overrunning session open", () => {
    const windows = roomSessionWindows([
      session("a", "10:00", "11:00", { delayMinutes: 20 }),
      session("b", "11:00", "12:00"),
      session("c", "11:00", "12:00", { trackId: "studio" }),
    ]);
    const byId = new Map(windows.map((window) => [window.sessionId, window]));
    expect(byId.get("a")!.end).toBe(at("11:20").toISOString());
    expect(byId.get("b")!.start).toBe(at("11:20").toISOString());
    expect(byId.get("b")!.opens).toBe(at("11:05").toISOString());
    expect(byId.get("c")!.start).toBe(at("11:00").toISOString());
  });

  it("lets a break absorb a delay", () => {
    const windows = roomSessionWindows([session("a", "10:00", "11:00", { delayMinutes: 10 }), session("b", "11:30", "12:30")]);
    expect(windows.find((window) => window.sessionId === "b")!.start).toBe(at("11:30").toISOString());
  });
});

describe("pickRoomSession", () => {
  const windows = roomSessionWindows([session("a", "10:00", "11:00"), session("b", "11:00", "12:00")]);

  it("finds nothing before the first window opens or after the last one ends", () => {
    expect(pickRoomSession(windows, ms("09:44"))).toBeNull();
    expect(pickRoomSession(windows, ms("12:00"))).toBeNull();
  });

  it("opens the lead-in exactly 15 minutes before and closes at the end", () => {
    expect(pickRoomSession(windows, ms("09:45"))?.sessionId).toBe("a");
    expect(pickRoomSession(windows, ms("10:30"))?.sessionId).toBe("a");
    expect(pickRoomSession(windows, ms("11:59"))?.sessionId).toBe("b");
  });

  it("gives an overlap to the session that starts later", () => {
    expect(pickRoomSession(windows, ms("10:50"))?.sessionId).toBe("b");
  });

  it("breaks a tie between two sessions planned at once by id, whatever the order", () => {
    const twins = roomSessionWindows([session("z", "10:00", "11:00"), session("m", "10:00", "11:00")]);
    expect(pickRoomSession(twins, ms("10:10"))?.sessionId).toBe("m");
    expect(pickRoomSession([...twins].reverse(), ms("10:10"))?.sessionId).toBe("m");
  });

  it("follows a delay: the next session opens later", () => {
    const delayed = roomSessionWindows([session("a", "10:00", "11:00", { delayMinutes: 30 }), session("b", "11:00", "12:00")]);
    expect(pickRoomSession(delayed, ms("10:50"))?.sessionId).toBe("a");
    expect(pickRoomSession(delayed, ms("11:20"))?.sessionId).toBe("b");
  });
});

describe("nextRoomSession and roomIdleMessage", () => {
  const windows = roomSessionWindows([session("a", "10:00", "11:00"), session("b", "13:00", "14:00")]);

  it("names the next session to open", () => {
    expect(nextRoomSession(windows, ms("11:30"))?.sessionId).toBe("b");
    expect(nextRoomSession(windows, ms("14:30"))).toBeNull();
  });

  it("says nothing is open, with the next title when there is one", () => {
    expect(roomIdleMessage("Main Hall", { title: "Panel" })).toBe("Nothing is open in Main Hall right now. Next: Panel.");
    expect(roomIdleMessage("Main Hall", null)).toBe("Nothing is open in Main Hall right now.");
  });
});

describe("groupSessionListsByRoom", () => {
  it("groups by track order and sorts each room by start", () => {
    const option = (listId: string, trackId: string, trackName: string, trackSortOrder: number, start: string) => ({ listId, sessionId: `s-${listId}`, title: `T ${listId}`, trackId, trackName, trackSortOrder, start: at(start).toISOString() });
    const groups = groupSessionListsByRoom([
      option("3", "studio", "Studio", 1, "09:00"),
      option("1", "hall", "Main Hall", 0, "11:00"),
      option("2", "hall", "Main Hall", 0, "10:00"),
    ]);
    expect(groups.map((group) => group.trackName)).toEqual(["Main Hall", "Studio"]);
    expect(groups[0]!.options.map((entry) => entry.listId)).toEqual(["2", "1"]);
  });
});

describe("schemas", () => {
  const target = { organisationSlug: "org", eventId: "event" };

  it("takes exactly one of a scan and a search pick in room mode", () => {
    expect(roomCheckInSchema.safeParse({ ...target, trackId: "t", rawInput: "code" }).success).toBe(true);
    expect(roomCheckInSchema.safeParse({ ...target, trackId: "t", rsvpId: "r" }).success).toBe(true);
    expect(roomCheckInSchema.safeParse({ ...target, trackId: "t" }).success).toBe(false);
    expect(roomCheckInSchema.safeParse({ ...target, trackId: "t", rawInput: "code", rsvpId: "r" }).success).toBe(false);
  });

  it("refuses unknown keys and NUL characters", () => {
    expect(sessionCheckInSettingSchema.safeParse({ ...target, enabled: true, extra: 1 }).success).toBe(false);
    expect(checkInListStationSchema.safeParse({ ...target, listId: "l\u0000", stationEnabled: true }).success).toBe(false);
    expect(roomCheckInSchema.safeParse({ ...target, trackId: "t", rawInput: "a\u0000b" }).success).toBe(false);
  });

  it("knows the door station as a list check-in source", () => {
    expect(CHECK_IN_LIST_SOURCES).toContain("venue-station");
  });
});
