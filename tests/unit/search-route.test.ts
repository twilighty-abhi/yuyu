import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ findMany: vi.fn() }));

vi.mock("@/lib/db", () => ({ prisma: { event: { findMany: mocks.findMany } } }));

import { GET } from "@/app/api/search/route";
import { GET as healthGet } from "@/app/api/health/route";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("public search API", () => {
  it("returns an explicit public DTO and never serializes event secrets", async () => {
    mocks.findMany.mockResolvedValue([{
      id: "event_1",
      organisationId: "org_private_id",
      title: "Public event",
      slug: "public-event",
      description: "Description",
      tags: ["community"],
      coverImageUrl: null,
      startDateTime: new Date("2026-09-01T09:00:00.000Z"),
      endDateTime: new Date("2026-09-01T10:00:00.000Z"),
      timezone: "UTC",
      location: "Town Hall",
      mapLinkUrl: null,
      isOnline: false,
      checkInStationPinHash: "sensitive-hash",
      checkInStationPinEncrypted: "sensitive-ciphertext",
      checkInStationSecretVersion: 7,
      organisation: { slug: "public-org", name: "Public Org" },
    }]);

    const response = await GET(new Request("https://events.example.test/api/search?q=public"));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.events).toEqual([{
      id: "event_1",
      title: "Public event",
      slug: "public-event",
      description: "Description",
      tags: ["community"],
      coverImageUrl: null,
      startDateTime: "2026-09-01T09:00:00.000Z",
      endDateTime: "2026-09-01T10:00:00.000Z",
      timezone: "UTC",
      location: "Town Hall",
      mapLinkUrl: null,
      isOnline: false,
      organisation: { slug: "public-org", name: "Public Org" },
    }]);
    expect(JSON.stringify(body)).not.toContain("sensitive-hash");
    expect(JSON.stringify(body)).not.toContain("sensitive-ciphertext");

    expect(mocks.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ page: { is: { isPublished: true } } }),
      select: expect.objectContaining({
        id: true,
        title: true,
        organisation: { select: { slug: true, name: true } },
      }),
    }));
  });

  it("never returns an online event's meeting link", async () => {
    mocks.findMany.mockResolvedValue([{
      id: "event_2",
      title: "Webinar",
      slug: "webinar",
      description: null,
      tags: [],
      coverImageUrl: null,
      startDateTime: new Date("2026-09-01T09:00:00.000Z"),
      endDateTime: new Date("2026-09-01T10:00:00.000Z"),
      timezone: "UTC",
      location: "https://meet.example.test/private-room",
      mapLinkUrl: null,
      isOnline: true,
      organisation: { slug: "public-org", name: "Public Org" },
    }]);

    const response = await GET(new Request("https://events.example.test/api/search?q=webinar"));
    const body = await response.json();

    expect(body.events[0]).toMatchObject({ isOnline: true, location: "" });
    expect(JSON.stringify(body)).not.toContain("private-room");
  });

  it("caps the query at the /discover length before searching", async () => {
    mocks.findMany.mockResolvedValue([]);
    await GET(new Request(`https://events.example.test/api/search?q=${"a".repeat(5000)}`));
    const where = mocks.findMany.mock.calls[0][0].where;
    expect(where.OR[0]).toEqual({ title: { contains: "a".repeat(120), mode: "insensitive" } });
  });

  it("is never stored, with or without results", async () => {
    mocks.findMany.mockResolvedValue([]);
    const empty = await GET(new Request("https://events.example.test/api/search"));
    expect(empty.headers.get("cache-control")).toBe("no-store");
    const results = await GET(new Request("https://events.example.test/api/search?q=public"));
    expect(results.headers.get("cache-control")).toBe("no-store");
  });
});

describe("public liveness probe", () => {
  it("reports liveness without process uptime", async () => {
    const response = await healthGet(new Request("https://events.example.test/api/health"));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = await response.json();
    expect(Object.keys(body).sort()).toEqual(["ok", "time"]);
    expect(body.ok).toBe(true);
  });
});
