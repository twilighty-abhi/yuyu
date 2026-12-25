import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ prisma: {} }));
vi.mock("@/lib/publicEventAccess", () => ({ resolvePublicEventAccess: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import {
  buildNowScreenData,
  minutesUntil,
  normaliseNowScreenNotice,
  NOW_SCREEN_MAX_FILTER_LENGTH,
  NOW_SCREEN_MAX_FILTERS,
  NOW_SCREEN_SESSIONS_PER_TRACK,
  nowAndNext,
  nowScreenFilterQuery,
  parseNowScreenFilters,
  sessionProgress,
  trackMatchesFilters,
  type NowScreenSession,
  type NowScreenSourceTrack,
} from "@/lib/nowScreen";
import { displayPath, generateDisplayToken, hashDisplayToken, isDisplayTokenShape } from "@/lib/nowScreenToken";
import { emptyNowScreenResponse, etagMatches, NOW_SCREEN_HEADERS, nowScreenEtag, nowScreenJsonResponse } from "@/lib/nowScreenServer";
import { nowScreenNoticeInput } from "@/lib/core/nowScreen";

const at = (hhmm: string, day = "2035-03-10") => new Date(`${day}T${hhmm}:00.000Z`);

function session(id: string, start: string, end: string, extra: Partial<NowScreenSourceTrack["sessions"][number]> = {}) {
  return {
    id,
    trackId: extra.trackId ?? "track_main",
    title: `Session ${id}`,
    type: "Talk",
    startDateTime: at(start),
    endDateTime: at(end),
    sortOrder: 0,
    delayMinutes: 0,
    speakerNames: [],
    ...extra,
  };
}

const EVENT = { title: "Example Conference", timezone: "UTC", startDateTime: at("09:00"), endDateTime: at("18:00") };
const NO_FILTERS = { tracks: [], rooms: [] };

describe("now screen filters", () => {
  it("reads repeated ?track= and ?room= values, trimmed, lower-cased and de-duplicated", () => {
    const filters = parseNowScreenFilters(new URLSearchParams("track=Main%20Hall&track=%20main%20hall%20&room=Workshop&track="));
    expect(filters).toEqual({ tracks: ["main hall"], rooms: ["workshop"] });
    expect(parseNowScreenFilters({ track: ["A", "B"], room: "C" })).toEqual({ tracks: ["a", "b"], rooms: ["c"] });
    expect(parseNowScreenFilters({})).toEqual(NO_FILTERS);
  });

  it("caps how many values and how long each one may be, and drops control characters", () => {
    const many = new URLSearchParams(Array.from({ length: 40 }, (_, index) => ["track", `t${index}`]));
    expect(parseNowScreenFilters(many).tracks).toHaveLength(NOW_SCREEN_MAX_FILTERS);
    const long = new URLSearchParams({ track: "x".repeat(NOW_SCREEN_MAX_FILTER_LENGTH + 1) });
    expect(parseNowScreenFilters(long).tracks).toEqual([]);
    expect(parseNowScreenFilters(new URLSearchParams({ room: "Hall\u0007 1" })).rooms).toEqual(["hall 1"]);
  });

  it("matches a track by id or name for ?track= and by name for ?room=, any of several values", () => {
    const track = { id: "track_main", name: "Main Hall" };
    expect(trackMatchesFilters(track, NO_FILTERS)).toBe(true);
    expect(trackMatchesFilters(track, { tracks: ["main hall"], rooms: [] })).toBe(true);
    expect(trackMatchesFilters(track, { tracks: ["track_main"], rooms: [] })).toBe(true);
    expect(trackMatchesFilters(track, { tracks: [], rooms: ["main hall"] })).toBe(true);
    expect(trackMatchesFilters(track, { tracks: [], rooms: ["track_main"] })).toBe(false);
    expect(trackMatchesFilters(track, { tracks: ["workshop"], rooms: ["main hall"] })).toBe(true);
    expect(trackMatchesFilters(track, { tracks: ["workshop"], rooms: [] })).toBe(false);
  });

  it("writes the filters back as a query string for the polled endpoint", () => {
    expect(nowScreenFilterQuery(NO_FILTERS)).toBe("");
    expect(nowScreenFilterQuery({ tracks: ["main hall"], rooms: ["a&b"] })).toBe("?track=main+hall&room=a%26b");
  });
});

describe("buildNowScreenData", () => {
  const tracks: NowScreenSourceTrack[] = [
    {
      id: "track_main",
      name: "Main Hall",
      sessions: [
        session("keynote", "09:00", "10:00", { delayMinutes: 15, speakerNames: ["Ada Example"] }),
        session("talk", "10:00", "11:00"),
        session("panel", "11:30", "12:30"),
        session("lunch", "12:30", "13:30"),
        session("afternoon", "13:30", "14:30"),
        session("closing", "17:00", "18:00"),
      ],
    },
    { id: "track_workshop", name: "Workshop room", sessions: [session("w1", "09:00", "09:45", { trackId: "track_workshop" })] },
    { id: "track_empty", name: "Overflow", sessions: [] },
  ];

  it("applies live delays per track, drops finished sessions and keeps a few upcoming ones", () => {
    const data = buildNowScreenData({ event: EVENT, notice: "", tracks, filters: NO_FILTERS, now: at("10:05") });
    const main = data.tracks.find((track) => track.id === "track_main")!;
    expect(main.sessions.map((item) => item.id)).toEqual(["keynote", "talk", "panel", "lunch"].slice(0, NOW_SCREEN_SESSIONS_PER_TRACK));
    // The keynote runs 15 minutes over, so at 10:05 it is still on; the next talk starts 15 minutes late.
    expect(main.sessions[0]).toMatchObject({ id: "keynote", lateMinutes: 0, overrunMinutes: 15, end: at("10:15").toISOString() });
    expect(main.sessions[1]).toMatchObject({ id: "talk", lateMinutes: 15, start: at("10:15").toISOString(), plannedStart: at("10:00").toISOString() });
    // The 30-minute break soaks up the rest: the panel is on time.
    expect(main.sessions[2]).toMatchObject({ id: "panel", lateMinutes: 0, start: at("11:30").toISOString() });
    expect(main.sessions[0]!.speakers).toEqual(["Ada Example"]);
  });

  it("keeps a track whose sessions are all over (with none) and leaves out tracks without sessions", () => {
    const data = buildNowScreenData({ event: EVENT, notice: "", tracks, filters: NO_FILTERS, now: at("10:05") });
    expect(data.tracks.map((track) => track.id)).toEqual(["track_main", "track_workshop"]);
    expect(data.tracks[1]!.sessions).toEqual([]);
  });

  it("narrows the tracks with the filters and says so", () => {
    const data = buildNowScreenData({ event: EVENT, notice: "", tracks, filters: { tracks: [], rooms: ["workshop room"] }, now: at("09:10") });
    expect(data.filtered).toBe(true);
    expect(data.tracks.map((track) => track.name)).toEqual(["Workshop room"]);
    const none = buildNowScreenData({ event: EVENT, notice: "", tracks, filters: { tracks: ["nowhere"], rooms: [] }, now: at("09:10") });
    expect(none.tracks).toEqual([]);
    expect(none.filtered).toBe(true);
  });

  it("returns only programme fields: no ids beyond tracks and sessions, no people or links", () => {
    const data = buildNowScreenData({ event: EVENT, notice: "  Lunch in the foyer  ", tracks, filters: NO_FILTERS, now: at("08:00") });
    expect(Object.keys(data).sort()).toEqual(["event", "filtered", "notice", "tracks"]);
    expect(Object.keys(data.event).sort()).toEqual(["end", "start", "timezone", "title"]);
    expect(Object.keys(data.tracks[0]!).sort()).toEqual(["id", "name", "sessions"]);
    expect(Object.keys(data.tracks[0]!.sessions[0]!).sort()).toEqual(["end", "id", "lateMinutes", "overrunMinutes", "plannedStart", "speakers", "start", "title", "type"]);
    expect(data.notice).toBe("Lunch in the foyer");
    expect(buildNowScreenData({ event: EVENT, notice: "   ", tracks, filters: NO_FILTERS, now: at("08:00") }).notice).toBeNull();
  });
});

describe("nowAndNext", () => {
  const list: NowScreenSession[] = [
    { id: "a", title: "A", type: "Talk", speakers: [], start: at("09:00").toISOString(), end: at("10:00").toISOString(), plannedStart: at("09:00").toISOString(), lateMinutes: 0, overrunMinutes: 0 },
    { id: "b", title: "B", type: "Talk", speakers: [], start: at("10:30").toISOString(), end: at("11:00").toISOString(), plannedStart: at("10:30").toISOString(), lateMinutes: 0, overrunMinutes: 0 },
    { id: "c", title: "C", type: "Talk", speakers: [], start: at("11:00").toISOString(), end: at("12:00").toISOString(), plannedStart: at("11:00").toISOString(), lateMinutes: 0, overrunMinutes: 0 },
  ];

  it("finds the running session with its progress and the next one", () => {
    const result = nowAndNext(list, at("09:15").getTime());
    expect(result.current?.id).toBe("a");
    expect(result.next?.id).toBe("b");
    expect(result.progress).toBeCloseTo(0.25);
  });

  it("moves on by itself between polls: a gap, the last session, and after the end", () => {
    expect(nowAndNext(list, at("10:00").getTime())).toMatchObject({ current: null, next: { id: "b" }, progress: null });
    expect(nowAndNext(list, at("11:30").getTime())).toMatchObject({ current: { id: "c" }, next: null });
    expect(nowAndNext(list, at("12:00").getTime())).toMatchObject({ current: null, next: null });
  });

  it("shows the earliest of two overlapping sessions as running", () => {
    const overlap = [list[0]!, { ...list[1]!, id: "late-start", start: at("09:30").toISOString(), end: at("10:15").toISOString() }];
    expect(nowAndNext(overlap, at("09:45").getTime()).current?.id).toBe("a");
  });

  it("clamps progress and counts whole minutes up", () => {
    expect(sessionProgress(list[0]!, at("08:00").getTime())).toBe(0);
    expect(sessionProgress(list[0]!, at("13:00").getTime())).toBe(1);
    expect(sessionProgress({ start: list[0]!.start, end: list[0]!.start }, at("09:00").getTime())).toBe(1);
    expect(minutesUntil(at("10:30").toISOString(), at("10:00").getTime() + 1000)).toBe(30);
    expect(minutesUntil(at("10:30").toISOString(), at("11:00").getTime())).toBe(0);
  });
});

describe("now screen notice", () => {
  const target = { organisationSlug: "example-org", eventId: "evt_1" };

  it("keeps one line: line breaks and control characters become spaces", () => {
    expect(normaliseNowScreenNotice("  Lunch\r\nin the\tfoyer now  ")).toBe("Lunch in the foyer now");
    expect(nowScreenNoticeInput.parse({ ...target, notice: "Doors\nopen" }).notice).toBe("Doors open");
    expect(nowScreenNoticeInput.parse({ ...target, notice: "   " }).notice).toBe("");
  });

  it("refuses more than 200 characters and unknown keys", () => {
    expect(nowScreenNoticeInput.safeParse({ ...target, notice: "x".repeat(200) }).success).toBe(true);
    expect(nowScreenNoticeInput.safeParse({ ...target, notice: "x".repeat(201) }).success).toBe(false);
    expect(nowScreenNoticeInput.safeParse({ ...target, notice: "ok", displayTokenHash: "a".repeat(64) }).success).toBe(false);
    expect(nowScreenNoticeInput.safeParse({ ...target, notice: "a\u0000b" }).success).toBe(false);
  });
});

describe("display link tokens", () => {
  it("are 256-bit base64url values stored only as a hex SHA-256 digest", () => {
    const first = generateDisplayToken();
    const second = generateDisplayToken();
    expect(first.raw).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(first.raw).not.toBe(second.raw);
    expect(first.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(first.hash).toBe(hashDisplayToken(first.raw));
    expect(first.hash).not.toContain(first.raw);
    expect(displayPath(first.raw)).toBe(`/display/${first.raw}`);
  });

  it("checks the shape before any lookup", () => {
    expect(isDisplayTokenShape("a".repeat(43))).toBe(true);
    for (const value of ["a".repeat(42), "a".repeat(44), `${"a".repeat(42)}=`, `${"a".repeat(42)}/`, "", null, 42]) {
      expect(isDisplayTokenShape(value), String(value)).toBe(false);
    }
  });
});

describe("now screen JSON answers", () => {
  const data = buildNowScreenData({ event: EVENT, notice: "", tracks: [], filters: NO_FILTERS, now: at("08:00") });

  it("send a strong ETag of the exact body and answer 304 to a matching If-None-Match", async () => {
    const first = nowScreenJsonResponse(new Request("https://events.example.test/api/now/a/b"), data);
    expect(first.status).toBe(200);
    const etag = first.headers.get("etag")!;
    const body = await first.text();
    expect(etag).toBe(nowScreenEtag(body));
    expect(JSON.parse(body)).toEqual(data);
    expect(first.headers.get("cache-control")).toBe(NOW_SCREEN_HEADERS["Cache-Control"]);

    const again = nowScreenJsonResponse(new Request("https://events.example.test/api/now/a/b", { headers: { "If-None-Match": etag } }), data);
    expect(again.status).toBe(304);
    expect(again.headers.get("etag")).toBe(etag);
    expect(await again.text()).toBe("");

    const changed = nowScreenJsonResponse(new Request("https://events.example.test/api/now/a/b", { headers: { "If-None-Match": etag } }), { ...data, notice: "New" });
    expect(changed.status).toBe(200);
    expect(changed.headers.get("etag")).not.toBe(etag);
  });

  it("matches weak, listed and wildcard validators, and nothing else", () => {
    expect(etagMatches(null, '"abc"')).toBe(false);
    expect(etagMatches('"abc"', '"abc"')).toBe(true);
    expect(etagMatches('W/"abc"', '"abc"')).toBe(true);
    expect(etagMatches('"x", "abc"', '"abc"')).toBe(true);
    expect(etagMatches("*", '"abc"')).toBe(true);
    expect(etagMatches('"abcd"', '"abc"')).toBe(false);
  });

  it("never stores answers and keeps not-found and too-many generic", async () => {
    expect(NOW_SCREEN_HEADERS["Cache-Control"]).toContain("no-store");
    const missing = emptyNowScreenResponse(404);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "Not found." });
    const limited = emptyNowScreenResponse(429);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("60");
  });
});
