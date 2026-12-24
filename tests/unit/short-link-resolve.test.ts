import { beforeEach, describe, expect, it, vi } from "vitest";
import { EventStatus } from "@prisma/client";

const mocks = vi.hoisted(() => ({
  findUnique: vi.fn(),
  groupFindUnique: vi.fn(),
  rateLimited: vi.fn(),
  recordShortLinkVisit: vi.fn(),
  recordGroupShortLinkVisit: vi.fn(),
  after: vi.fn((task: () => unknown) => task()),
}));

vi.mock("@/lib/db", () => ({ prisma: { event: { findUnique: mocks.findUnique }, eventGroup: { findUnique: mocks.groupFindUnique } } }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: mocks.rateLimited }));
vi.mock("@/lib/pageAnalytics/record", () => ({ recordShortLinkVisit: mocks.recordShortLinkVisit, recordGroupShortLinkVisit: mocks.recordGroupShortLinkVisit }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "user-agent": "test" }) }));
vi.mock("next/server", () => ({ after: mocks.after }));

import { resolveShortCode, resolveShortLinkSegment, resolveShortLinkTarget } from "@/lib/shortLinkResolve";

function event(overrides: Partial<{ status: EventStatus; page: { isPublished: boolean } | null }> = {}) {
  return {
    id: "event_1",
    slug: "spring-meetup",
    status: EventStatus.PUBLISHED,
    organisation: { slug: "trivandrum-devs" },
    page: { isPublished: true },
    ...overrides,
  };
}

describe("resolveShortCode", () => {
  beforeEach(() => {
    mocks.findUnique.mockReset();
    mocks.groupFindUnique.mockReset().mockResolvedValue(null);
    mocks.rateLimited.mockReset().mockResolvedValue(false);
  });

  it("returns the canonical public path for a published, released event", async () => {
    mocks.findUnique.mockResolvedValue(event());
    await expect(resolveShortCode("aB3x9Kq")).resolves.toBe("/trivandrum-devs/spring-meetup");
    expect(mocks.findUnique).toHaveBeenCalledWith({
      where: { shortCode: "aB3x9Kq" },
      select: {
        id: true,
        slug: true,
        status: true,
        organisation: { select: { slug: true } },
        page: { select: { isPublished: true } },
      },
    });
  });

  it("rejects malformed codes without touching the database", async () => {
    for (const code of ["ab3x9kq", "aB3x9K", "aB3x9Kqq", "aB3-9Kq", "", "../aB3x9", "ABCDEFG/"]) {
      await expect(resolveShortCode(code)).resolves.toBeNull();
    }
    expect(mocks.findUnique).not.toHaveBeenCalled();
  });

  it("returns null for an unknown code", async () => {
    mocks.findUnique.mockResolvedValue(null);
    await expect(resolveShortCode("aB3x9Kq")).resolves.toBeNull();
  });

  it("never reveals the slug of an event that is not publicly live", async () => {
    for (const status of [EventStatus.DRAFT, EventStatus.HIDDEN, EventStatus.CANCELLED]) {
      mocks.findUnique.mockResolvedValue(event({ status }));
      await expect(resolveShortCode("aB3x9Kq"), status).resolves.toBeNull();
    }
    mocks.findUnique.mockResolvedValue(event({ page: { isPublished: false } }));
    await expect(resolveShortCode("aB3x9Kq")).resolves.toBeNull();
    mocks.findUnique.mockResolvedValue(event({ page: null }));
    await expect(resolveShortCode("aB3x9Kq")).resolves.toBeNull();
  });
});

describe("resolveShortLinkSegment", () => {
  beforeEach(() => {
    mocks.findUnique.mockReset();
    mocks.groupFindUnique.mockReset().mockResolvedValue(null);
    mocks.rateLimited.mockReset().mockResolvedValue(false);
  });

  it("rate limits code-shaped lookups before resolving them", async () => {
    mocks.findUnique.mockResolvedValue(event());
    await expect(resolveShortLinkSegment("Kq9x3Ba")).resolves.toBe("/trivandrum-devs/spring-meetup");
    expect(mocks.rateLimited).toHaveBeenCalledWith("shortLink");
    // The visit is counted after the redirect, against the event (docs/FEATURES.md, "Page visits").
    expect(mocks.recordShortLinkVisit).toHaveBeenCalledWith("event_1", expect.any(Headers));
  });

  it("never counts a short-link visit for an unknown or hidden code", async () => {
    mocks.recordShortLinkVisit.mockReset();
    mocks.findUnique.mockResolvedValue(event({ status: EventStatus.DRAFT }));
    await expect(resolveShortLinkSegment("Hd9x3Ba")).resolves.toBeNull();
    expect(mocks.recordShortLinkVisit).not.toHaveBeenCalled();
  });

  it("treats a rate-limited lookup like an unknown code and skips the database", async () => {
    mocks.rateLimited.mockResolvedValue(true);
    await expect(resolveShortLinkSegment("Zz9x3Ba")).resolves.toBeNull();
    expect(mocks.findUnique).not.toHaveBeenCalled();
  });

  it("does not spend the limiter on ordinary unknown organisation slugs", async () => {
    await expect(resolveShortLinkSegment("no-such-org")).resolves.toBeNull();
    expect(mocks.rateLimited).not.toHaveBeenCalled();
    expect(mocks.findUnique).not.toHaveBeenCalled();
  });
});

describe("event group short codes", () => {
  beforeEach(() => {
    mocks.findUnique.mockReset().mockResolvedValue(null);
    mocks.groupFindUnique.mockReset();
    mocks.rateLimited.mockReset().mockResolvedValue(false);
  });

  it("returns the group page path for a published group", async () => {
    mocks.groupFindUnique.mockResolvedValue({ slug: "makerfaire", isPublished: true, organisation: { slug: "maker-faire-kochi" } });
    await expect(resolveShortCode("Gr0up12")).resolves.toBe("/maker-faire-kochi/g/makerfaire");
    await expect(resolveShortLinkTarget("Gr0up12")).resolves.toEqual({ kind: "group", orgSlug: "maker-faire-kochi", groupSlug: "makerfaire" });
    expect(mocks.groupFindUnique).toHaveBeenCalledWith({
      where: { shortCode: "Gr0up12" },
      select: { slug: true, isPublished: true, organisation: { select: { slug: true } } },
    });
  });

  it("never reveals the slug of an unpublished group", async () => {
    mocks.groupFindUnique.mockResolvedValue({ slug: "secret-plans", isPublished: false, organisation: { slug: "maker-faire-kochi" } });
    await expect(resolveShortCode("Gr0up12")).resolves.toBeNull();
  });

  it("does not look for a group when an event owns the code, even an unreleased one", async () => {
    mocks.findUnique.mockResolvedValue(event({ status: EventStatus.DRAFT }));
    await expect(resolveShortCode("aB3x9Kq")).resolves.toBeNull();
    expect(mocks.groupFindUnique).not.toHaveBeenCalled();
  });

  it("returns null when neither an event nor a group has the code", async () => {
    mocks.groupFindUnique.mockResolvedValue(null);
    await expect(resolveShortCode("Gr0up12")).resolves.toBeNull();
  });

  it("counts a visit through a published group's short link, after the redirect", async () => {
    mocks.groupFindUnique.mockResolvedValue({ slug: "makerfaire", isPublished: true, organisation: { slug: "maker-faire-kochi" } });
    mocks.recordShortLinkVisit.mockReset();
    mocks.recordGroupShortLinkVisit.mockReset();
    mocks.after.mockClear();
    await expect(resolveShortLinkSegment("Gr0up77")).resolves.toBe("/maker-faire-kochi/g/makerfaire");
    expect(mocks.after).toHaveBeenCalledTimes(1);
    expect(mocks.recordGroupShortLinkVisit).toHaveBeenCalledWith({ orgSlug: "maker-faire-kochi", groupSlug: "makerfaire" }, expect.any(Headers));
    expect(mocks.recordShortLinkVisit).not.toHaveBeenCalled();
  });

  it("never counts an unpublished group's short link", async () => {
    mocks.groupFindUnique.mockResolvedValue({ slug: "secret-plans", isPublished: false, organisation: { slug: "maker-faire-kochi" } });
    mocks.recordGroupShortLinkVisit.mockReset();
    await expect(resolveShortLinkSegment("Gr0up78")).resolves.toBeNull();
    expect(mocks.recordGroupShortLinkVisit).not.toHaveBeenCalled();
  });

  it("rate limits group lookups like event lookups", async () => {
    mocks.rateLimited.mockResolvedValue(true);
    await expect(resolveShortLinkSegment("Gr0up99")).resolves.toBeNull();
    expect(mocks.groupFindUnique).not.toHaveBeenCalled();
  });
});
