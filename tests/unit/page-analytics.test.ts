import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ prisma: {} }));

import {
  DIRECT_SOURCE,
  entrySource,
  isLikelyBot,
  isMobileUserAgent,
  normalizeReferrerHost,
  normalizeTrafficValue,
  optedOut,
  pageViewBodySchema,
  parseSourceKey,
  sourceKey,
  sourceLabel,
  utcDay,
  viewTarget,
} from "@/lib/pageAnalytics/normalize";
import { capSources } from "@/lib/pageAnalytics/flush";
import { counterKeys, memoryStore, pairTarget } from "@/lib/pageAnalytics/store";
import { fillDays, rankSources } from "@/lib/pageAnalytics/read";

describe("normalising sources", () => {
  it("lowercases, collapses anything unusual into hyphens, trims and caps at 64", () => {
    expect(normalizeTrafficValue("  Spring Launch 2027!! ")).toBe("spring-launch-2027");
    expect(normalizeTrafficValue("Ünïcödé Café")).toBe("unicode-cafe");
    expect(normalizeTrafficValue("événement_été")).toBe("evenement_ete");
    expect(normalizeTrafficValue("a".repeat(100))).toHaveLength(64);
    expect(normalizeTrafficValue("<script>alert(1)</script>")).toBe("script-alert-1-script");
    expect(normalizeTrafficValue("\t\n")).toBe("");
    expect(normalizeTrafficValue(42)).toBe("");
  });

  it("keeps only plain host names, without www., and maps link redirectors to their site", () => {
    expect(normalizeReferrerHost("WWW.Example.org")).toBe("example.org");
    expect(normalizeReferrerHost("t.co")).toBe("x.com");
    expect(normalizeReferrerHost("l.facebook.com")).toBe("facebook.com");
    expect(normalizeReferrerHost("192.168.1.10")).toBe("");
    expect(normalizeReferrerHost("example.org:8080")).toBe("");
    expect(normalizeReferrerHost("https://example.org/path")).toBe("");
    expect(normalizeReferrerHost("localhost")).toBe("");
  });

  it("prefers the link's utm values, then an outside referrer, then direct", () => {
    expect(entrySource({ s: "Newsletter", m: "Email", c: "Week 1", h: "mail.google.com" }, "yuyu.test")).toEqual({ source: "newsletter", medium: "email", campaign: "week-1" });
    expect(entrySource({ h: "www.linkedin.com" }, "yuyu.test")).toEqual({ source: "linkedin.com", medium: "", campaign: "" });
    expect(entrySource({ h: "yuyu.test" }, "yuyu.test")).toEqual(DIRECT_SOURCE);
    expect(entrySource({}, null)).toEqual(DIRECT_SOURCE);
    // A medium or campaign without a source is not a source.
    expect(entrySource({ m: "email" }, null)).toEqual(DIRECT_SOURCE);
  });

  it("round-trips source keys and labels them for organisers", () => {
    const source = { source: "newsletter", medium: "email", campaign: "" };
    expect(parseSourceKey(sourceKey(source))).toEqual(source);
    expect(parseSourceKey("only-one-part")).toBeNull();
    expect(sourceLabel(DIRECT_SOURCE)).toBe("Direct or unknown");
    expect(sourceLabel({ source: "other", medium: "", campaign: "" })).toBe("Other sources");
    expect(sourceLabel(source)).toBe("newsletter");
  });
});

describe("the beacon body", () => {
  const id = "cm0000000000000000000001";
  it("accepts an event id with optional short source fields and nothing else", () => {
    expect(pageViewBodySchema.safeParse({ e: id }).success).toBe(true);
    expect(pageViewBodySchema.safeParse({ e: id, i: true, h: "example.org", s: "a", m: "b", c: "c" }).success).toBe(true);
    expect(pageViewBodySchema.safeParse({ e: id, url: "https://example.org/?token=secret" }).success).toBe(false);
    expect(pageViewBodySchema.safeParse({ e: "../etc/passwd" }).success).toBe(false);
    expect(pageViewBodySchema.safeParse({ e: id, s: "x".repeat(201) }).success).toBe(false);
  });

  it("accepts exactly one target: an event (e) or an event group (g)", () => {
    const group = "cm0000000000000000000002";
    const parsed = pageViewBodySchema.safeParse({ g: group, i: true });
    expect(parsed.success).toBe(true);
    expect(viewTarget(parsed.data!)).toEqual({ kind: "group", id: group });
    expect(viewTarget(pageViewBodySchema.parse({ e: id, s: "a" }))).toEqual({ kind: "event", id });
    expect(pageViewBodySchema.safeParse({ g: group, h: "example.org", s: "a", m: "b", c: "c" }).success).toBe(true);
    expect(pageViewBodySchema.safeParse({ e: id, g: group }).success).toBe(false);
    expect(pageViewBodySchema.safeParse({}).success).toBe(false);
    expect(pageViewBodySchema.safeParse({ i: true, s: "a" }).success).toBe(false);
    expect(pageViewBodySchema.safeParse({ g: "../etc/passwd" }).success).toBe(false);
    expect(pageViewBodySchema.safeParse({ g: group, extra: 1 }).success).toBe(false);
    expect(pageViewBodySchema.safeParse({ g: group, m: "x".repeat(201) }).success).toBe(false);
  });
});

describe("who is counted", () => {
  it("skips crawlers, previews, scripts and empty user agents, and spots phones", () => {
    for (const agent of ["Googlebot/2.1", "facebookexternalhit/1.1", "Mozilla/5.0 HeadlessChrome/120.0", "curl/8.4.0", "python-requests/2.31", "", null]) expect(isLikelyBot(agent), String(agent)).toBe(true);
    expect(isLikelyBot("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36")).toBe(false);
    expect(isMobileUserAgent("Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36")).toBe(true);
    expect(isMobileUserAgent("Mozilla/5.0 (Linux; Android 14; Tablet) AppleWebKit/537.36 Chrome/131.0 Safari/537.36")).toBe(false);
  });

  it("honours Do Not Track and Global Privacy Control", () => {
    expect(optedOut(new Headers({ dnt: "1" }))).toBe(true);
    expect(optedOut(new Headers({ "sec-gpc": "1" }))).toBe(true);
    expect(optedOut(new Headers({ dnt: "0" }))).toBe(false);
  });

  it("uses UTC calendar days", () => {
    expect(utcDay(new Date("2027-01-04T23:59:59-05:00"))).toBe("2027-01-05");
  });
});

describe("capSources", () => {
  it("keeps known sources, adds new ones up to 50 a day and folds the rest into other", () => {
    const existing = new Set(Array.from({ length: 49 }, (_, index) => sourceKey({ source: `s${index}`, medium: "", campaign: "" })));
    const incoming = new Map([
      [sourceKey({ source: "s3", medium: "", campaign: "" }), { views: 2, registrations: 1 }],
      [sourceKey({ source: "new-a", medium: "", campaign: "" }), { views: 1, registrations: 0 }],
      [sourceKey({ source: "new-b", medium: "", campaign: "" }), { views: 4, registrations: 2 }],
      [sourceKey({ source: "new-c", medium: "", campaign: "" }), { views: 1, registrations: 0 }],
    ]);
    const kept = capSources(existing, incoming);
    expect(kept.map((entry) => [entry.source.source, entry.views, entry.registrations])).toEqual([
      ["s3", 2, 1],
      ["new-a", 1, 0],
      ["other", 5, 2],
    ]);
  });
});

describe("memoryStore", () => {
  it("adds up views, visitors, sources and registrations per event-day, takes them once and restores them", async () => {
    const store = memoryStore();
    const source = { source: "newsletter", medium: "", campaign: "" };
    await store.addView("2027-01-04", "event_a", { mobile: true, visitorHash: "h1", source });
    await store.addView("2027-01-04", "event_a", { mobile: false, visitorHash: "h1", source: null });
    await store.addView("2027-01-04", "event_a", { mobile: false, visitorHash: "h2", source: DIRECT_SOURCE });
    await store.addRegistration("2027-01-04", "event_a", source);
    await store.addShortLinkVisit("2027-01-04", "event_a");
    await store.addSponsorSectionView("2027-01-04", "event_a");
    await store.addSponsorSectionView("2027-01-04", "event_a");
    expect(await store.dailySalt("2027-01-04")).toBe(await store.dailySalt("2027-01-04"));
    expect(await store.dailySalt("2027-01-05")).not.toBe(await store.dailySalt("2027-01-04"));

    const [pair] = await store.take(10);
    expect(pair).toMatchObject({ day: "2027-01-04", eventId: "event_a", counts: { views: 3, mobile: 1, short: 1, sponsors: 2 }, visitors: 2 });
    expect(pair!.sources.get(sourceKey(source))).toEqual({ views: 1, registrations: 1 });
    expect(await store.take(10)).toEqual([]);

    await store.restore(pair!);
    const [again] = await store.take(10);
    expect(again!.counts).toEqual({ views: 3, mobile: 1, short: 1, sponsors: 2 });
  });

  it("keeps an event group's counts apart from an event with the same id", async () => {
    const store = memoryStore();
    const source = { source: "poster", medium: "print", campaign: "" };
    await store.addView("2027-01-04", "same_id", { mobile: false, visitorHash: "h1", source });
    await store.addView("2027-01-04", { kind: "group", id: "same_id" }, { mobile: true, visitorHash: "h1", source });
    await store.addView("2027-01-04", { kind: "group", id: "same_id" }, { mobile: false, visitorHash: "h2", source: null });
    await store.addShortLinkVisit("2027-01-04", { kind: "group", id: "same_id" });
    await store.addRegistration("2027-01-04", { kind: "group", id: "same_id" }, source);

    const taken = await store.take(10);
    expect(taken).toHaveLength(2);
    const event = taken.find((pair) => pair.kind === "event")!;
    const group = taken.find((pair) => pair.kind === "group")!;
    expect(event).toMatchObject({ eventId: "same_id", counts: { views: 1, mobile: 0, short: 0 }, visitors: 1 });
    expect(event.groupId).toBeUndefined();
    expect(group).toMatchObject({ groupId: "same_id", counts: { views: 2, mobile: 1, short: 1 }, visitors: 2 });
    expect(group.eventId).toBeUndefined();
    expect(group.sources.get(sourceKey(source))).toEqual({ views: 1, registrations: 1 });
    expect(pairTarget(group)).toEqual({ kind: "group", id: "same_id" });

    await store.restore(group);
    const [again] = await store.take(10);
    expect(again).toMatchObject({ kind: "group", groupId: "same_id", counts: { views: 2, mobile: 1, short: 1 } });
  });
});

describe("Redis keys", () => {
  it("leaves event keys as they were and gives groups their own keys and queue", () => {
    expect(counterKeys("2027-01-04", { kind: "event", id: "evt1" })).toEqual({
      counts: "yuyu:pa:c:2027-01-04:evt1",
      sourceViews: "yuyu:pa:sv:2027-01-04:evt1",
      sourceRegistrations: "yuyu:pa:sr:2027-01-04:evt1",
      visitors: "yuyu:pa:u:2027-01-04:evt1",
      dirty: "yuyu:pa:dirty",
      member: "2027-01-04:evt1",
    });
    expect(counterKeys("2027-01-04", { kind: "group", id: "evt1" })).toEqual({
      counts: "yuyu:pa:g:c:2027-01-04:evt1",
      sourceViews: "yuyu:pa:g:sv:2027-01-04:evt1",
      sourceRegistrations: "yuyu:pa:g:sr:2027-01-04:evt1",
      visitors: "yuyu:pa:g:u:2027-01-04:evt1",
      dirty: "yuyu:pa:g:dirty",
      member: "2027-01-04:evt1",
    });
  });
});

describe("reading visits", () => {
  it("fills the last 30 UTC days with zeroes and ranks sources by visits", () => {
    const days = fillDays([{ day: new Date(Date.UTC(2027, 0, 4)), views: 7, visitors: 5 }], new Date(Date.UTC(2027, 0, 5, 12)));
    expect(days).toHaveLength(30);
    expect(days.at(-1)).toEqual({ day: "2027-01-05", views: 0, visitors: 0 });
    expect(days.at(-2)).toEqual({ day: "2027-01-04", views: 7, visitors: 5 });

    const ranked = rankSources(
      [
        { source: "", medium: "", campaign: "", views: 10, registrations: 1 },
        { source: "a", medium: "", campaign: "", views: 3, registrations: 2 },
        { source: "b", medium: "", campaign: "", views: 3, registrations: 0 },
        { source: "c", medium: "", campaign: "", views: 1, registrations: 1 },
      ],
      2,
    );
    expect(ranked.sources.map((row) => row.label)).toEqual(["Direct or unknown", "a"]);
    expect(ranked.otherSources).toEqual({ views: 4, registrations: 1 });
  });
});
