import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  limit: vi.fn(),
  render: vi.fn(),
  loadKit: vi.fn(),
  loadAttendee: vi.fn(),
  download: vi.fn(),
}));
vi.mock("@/lib/rateLimit", () => ({ getClientIpFromHeaders: () => "198.51.100.7", checkRateLimitById: mocks.limit }));
vi.mock("@/lib/instanceBrandingSettings", () => ({ getInstanceBranding: async () => ({ name: "Yuyu", custom: false, customName: false, logo: null, homePath: null }) }));
vi.mock("@/lib/storage", () => ({ downloadFile: mocks.download }));
vi.mock("@/lib/og/shareCard", () => ({ darkLockup: async () => "data:image/svg+xml;base64,", lightLockup: async () => "data:image/svg+xml;base64,", instanceLogo: async () => null }));
vi.mock("next/og", () => ({
  ImageResponse: class {
    constructor() {
      mocks.render();
    }
    async arrayBuffer() {
      return new TextEncoder().encode("png-bytes").buffer;
    }
  },
}));
vi.mock("@/lib/shareKitData", () => ({ loadShareKitCard: mocks.loadKit, loadAttendeeShareCard: mocks.loadAttendee }));

import { clearRenderCaches } from "@/lib/imageWork";
import { shareKitFileName, shareKitResponse } from "@/lib/og/shareKitRender";
import type { ShareCardSource } from "@/lib/shareKitData";
import { GET as kitRoute } from "@/app/api/share-kit/[kind]/[id]/route";
import { GET as ticketRoute } from "@/app/api/ticket/[token]/share-card/route";

const SPEAKER_ID = "ckspeaker0000000000000001";
const TOKEN = "ticketTokenExample_123";

function source(overrides: Partial<ShareCardSource> = {}): ShareCardSource {
  return {
    kind: "speaker",
    eventId: "ckevent000000000000000001",
    organisationId: "ckorg00000000000000000001",
    orgSlug: "acme",
    eventSlug: "hardware-night",
    organisationName: "Example Makers",
    eventTitle: "Hardware Night",
    dateLine: "Saturday, 14 March 2030",
    accent: "#C2410C",
    background: "ink",
    coverKey: null,
    imageKey: null,
    personName: "Ada Lovelace",
    personDetail: null,
    ...overrides,
  };
}

const kit = (kind: string, id: string, query = "") =>
  kitRoute(new Request(`http://localhost/api/share-kit/${kind}/${id}${query}`), { params: Promise.resolve({ kind, id }) } as never);
const ticket = (token: string, query = "") =>
  ticketRoute(new Request(`http://localhost/api/ticket/${token}/share-card${query}`), { params: Promise.resolve({ token }) } as never);

beforeEach(() => {
  vi.clearAllMocks();
  clearRenderCaches();
  mocks.limit.mockResolvedValue(true);
  mocks.download.mockResolvedValue(null);
});

describe("GET /api/share-kit/:kind/:id", () => {
  it("answers every refusal with the same empty 404 before reading anything", async () => {
    const responses = [await kit("attendee", SPEAKER_ID), await kit("speaker", "not-an-id"), await kit("speaker", SPEAKER_ID, "?format=poster")];
    for (const response of responses) {
      expect(response.status).toBe(404);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.text()).toBe("");
    }
    expect(mocks.loadKit).not.toHaveBeenCalled();
  });

  it("answers a speaker or sponsor that may not be shared with the same 404", async () => {
    mocks.loadKit.mockResolvedValue(null);
    const response = await kit("sponsor", SPEAKER_ID);
    expect(mocks.loadKit).toHaveBeenCalledWith("sponsor", SPEAKER_ID);
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("");
    expect(mocks.render).not.toHaveBeenCalled();
  });

  it("serves a published kit as a briefly cacheable PNG, and as a download when asked", async () => {
    mocks.loadKit.mockResolvedValue(source());
    const inline = await kit("speaker", SPEAKER_ID, "?format=story");
    expect(inline.status).toBe(200);
    expect(inline.headers.get("content-type")).toBe("image/png");
    expect(inline.headers.get("cache-control")).toBe("public, max-age=300");
    expect(inline.headers.get("content-disposition")).toBe("inline");
    const download = await kit("speaker", SPEAKER_ID, "?format=story&download=1");
    expect(download.headers.get("content-disposition")).toBe('attachment; filename="hardware-night-speaker-story.png"');
    // Same inputs: rendered once, the second served from the cache.
    expect(mocks.render).toHaveBeenCalledTimes(1);
  });
});

describe("GET /api/ticket/:token/share-card", () => {
  it("refuses a malformed token or format without a lookup, privately", async () => {
    for (const response of [await ticket("bad token!"), await ticket(TOKEN, "?format=poster")]) {
      expect(response.status).toBe(404);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    }
    expect(mocks.loadAttendee).not.toHaveBeenCalled();
  });

  it("leaves the guest's name off unless they ask for it", async () => {
    mocks.loadAttendee.mockResolvedValue(null);
    await ticket(TOKEN);
    await ticket(TOKEN, "?name=1");
    await ticket(TOKEN, "?name=yes");
    expect(mocks.loadAttendee.mock.calls).toEqual([
      [TOKEN, false],
      [TOKEN, true],
      [TOKEN, false],
    ]);
  });

  it("serves a guest's card privately and never caches it in shared caches", async () => {
    mocks.loadAttendee.mockResolvedValue(source({ kind: "attendee", personName: null }));
    const response = await ticket(TOKEN, "?format=landscape&download=1");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("content-disposition")).toBe('attachment; filename="hardware-night-attendee-landscape.png"');
  });
});

describe("share kit rendering", () => {
  it("counts only renders against the per-address limit and refuses beyond it", async () => {
    await shareKitResponse(source(), { format: "square", download: false, cacheControl: "x", clientIp: "198.51.100.7" });
    await shareKitResponse(source(), { format: "square", download: false, cacheControl: "x", clientIp: "198.51.100.7" });
    expect(mocks.limit).toHaveBeenCalledTimes(1);
    expect(mocks.limit).toHaveBeenCalledWith("ogImage", "ip:198.51.100.7");
    mocks.limit.mockResolvedValue(false);
    const refused = await shareKitResponse(source({ eventTitle: "Another" }), { format: "square", download: false, cacheControl: "x", clientIp: "198.51.100.7" });
    expect(refused.status).toBe(429);
    expect(mocks.render).toHaveBeenCalledTimes(1);
  });

  it("renders a card again when anything drawn on it changes", async () => {
    await shareKitResponse(source(), { format: "square", download: false, cacheControl: "x", clientIp: "ip" });
    await shareKitResponse(source({ personName: "Grace Hopper" }), { format: "square", download: false, cacheControl: "x", clientIp: "ip" });
    await shareKitResponse(source(), { format: "story", download: false, cacheControl: "x", clientIp: "ip" });
    expect(mocks.render).toHaveBeenCalledTimes(3);
  });

  it("still draws the card when a stored image is missing", async () => {
    const response = await shareKitResponse(source({ imageKey: "organisations/x/event-speakers/missing.webp", background: "cover", coverKey: "organisations/x/event-covers/missing.webp" }), {
      format: "square",
      download: false,
      cacheControl: "x",
      clientIp: "ip",
    });
    expect(response.status).toBe(200);
    expect(mocks.download).toHaveBeenCalledTimes(2);
  });

  it("makes a plain file name from the event title", () => {
    expect(shareKitFileName({ eventTitle: "Ünïcode & <Tags> / Night", kind: "sponsor" }, "square")).toBe("n-code-tags-night-sponsor-square.png");
    expect(shareKitFileName({ eventTitle: "!!!", kind: "speaker" }, "story")).toBe("event-speaker-story.png");
  });
});
