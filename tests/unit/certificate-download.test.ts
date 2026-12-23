import { beforeEach, describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import { defaultNameArea } from "@/lib/certificateTemplate";
const mocks = vi.hoisted(() => ({ find: vi.fn(), render: vi.fn(), limit: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: { eventFeedbackResponse: { findUnique: mocks.find } } }));
vi.mock("@/lib/rateLimit", () => ({ getClientIpFromHeaders: () => "203.0.113.9", checkRateLimitById: mocks.limit }));
vi.mock("@/lib/renderCertificate", async (original) => ({ ...await original<typeof import("@/lib/renderCertificate")>(), renderCustomCertificate: mocks.render }));
vi.mock("next/navigation", () => ({ notFound: () => { throw new Error("NOT_FOUND"); } }));
import { GET } from "@/app/api/feedback/certificate/[token]/route";
import { clearRenderCaches } from "@/lib/imageWork";
import { certificateMergeValues, defaultCertificateSvg, renderDefaultCertificate } from "@/lib/renderCertificate";
const token = "a".repeat(64);
const template = { ...defaultNameArea, backgroundKey: "organisations/org_1/certificate-backgrounds/12345678-1234-4123-8123-123456789abc.webp" };
const row = (certificateTemplate: unknown) => ({
  certificateToken: token, certificateTemplate, submittedAt: new Date("2026-10-15T10:00:00Z"),
  rsvp: { status: "CONFIRMED", guestName: "Alex", user: null },
  form: { certificateEnabled: false, certificateTemplate: null, event: { title: "Launch", organisationId: "org_1", startDateTime: new Date("2026-10-13T20:00:00Z"), timezone: "Asia/Kolkata", organisation: { name: "Community" } } },
});
const get = () => GET(new Request("https://example.test"), { params: Promise.resolve({ token }) });
beforeEach(() => {
  vi.clearAllMocks();
  clearRenderCaches();
  mocks.limit.mockResolvedValue(true);
  mocks.render.mockResolvedValue(Buffer.from("jpeg"));
  mocks.find.mockResolvedValue(row(template));
});
describe("certificate downloads", () => {
  it("uses the issued snapshot even after the organiser disables certificates", async () => {
    const result = await get();
    expect(mocks.render).toHaveBeenCalledWith(
      { version: 2, backgroundKey: template.backgroundKey, elements: [expect.objectContaining({ id: "name", text: "{{name}}" })] },
      { name: "Alex", event: "Launch", eventDate: "14 Oct 2026", organisation: "Community", issueDate: "15 Oct 2026" },
      "org_1",
    );
    expect(result.headers.get("Content-Type")).toBe("image/jpeg");
    expect(result.headers.get("Cache-Control")).toBe("private, no-store");
  });
  it("does not render certificates for missing or ineligible registrations", async () => {
    mocks.find.mockResolvedValue({ certificateToken: token, rsvp: { status: "WAITLISTED" } });
    await expect(get()).rejects.toThrow("NOT_FOUND");
    expect(mocks.render).not.toHaveBeenCalled();
  });
  it("serves a repeated download from the render cache and renders again when anything on it changes", async () => {
    await get();
    await get();
    expect(mocks.render).toHaveBeenCalledTimes(1);
    mocks.find.mockResolvedValue({ ...row(template), rsvp: { status: "CONFIRMED", guestName: "Alex Renamed", user: null } });
    await get();
    expect(mocks.render).toHaveBeenCalledTimes(2);
  });
  it("charges the per-address limit only for renders, never for repeat downloads", async () => {
    await get();
    await get();
    expect(mocks.limit).toHaveBeenCalledTimes(1);
    expect(mocks.limit).toHaveBeenCalledWith("certificateDownload", "ip:203.0.113.9");
    mocks.limit.mockResolvedValue(false);
    // A cached certificate is still served when the address is over its limit.
    await expect(get()).resolves.toMatchObject({ status: 200 });
    mocks.find.mockResolvedValue({ ...row(template), rsvp: { status: "CONFIRMED", guestName: "Someone Else", user: null } });
    const refused = await get();
    expect(refused.status).toBe(429);
    expect(mocks.render).toHaveBeenCalledTimes(1);
  });
});

describe("default certificate", () => {
  // A full render (SVG rasterised, text shaped, JPEG encoded) is a fixed amount
  // of CPU work; in a full parallel run on a busy machine it once took more
  // than the default 5 s. The wall clock is not what these tests check.
  const RENDER_TIMEOUT_MS = 30_000;
  const values = certificateMergeValues({ name: "Alex", eventTitle: "Launch", eventStart: new Date("2026-10-13T20:00:00Z"), timeZone: "Asia/Kolkata", organisationName: "Community", issuedAt: new Date("2026-12-31T20:00:00Z") });

  /**
   * Horizontal extent of the dark pixels in one band of the rendered
   * certificate, inside the frame's border (x 45-1555): text that runs into
   * the border touches the band's edges.
   */
  async function inkSpan(jpeg: Buffer, top: number, height: number) {
    const { data, info } = await sharp(jpeg).extract({ left: 45, top, width: 1510, height }).greyscale().raw().toBuffer({ resolveWithObject: true });
    let left = info.width;
    let right = -1;
    for (let y = 0; y < info.height; y += 1) for (let x = 0; x < info.width; x += 1) {
      if (data[y * info.width + x]! < 128) { left = Math.min(left, x); right = Math.max(right, x); }
    }
    return { left, right, width: right - left + 1 };
  }

  it("fits the title inside the frame", async () => {
    const jpeg = await renderDefaultCertificate(values);
    // The title's baseline is at y=340; its capitals sit in this band, clear of the frame.
    const title = await inkSpan(jpeg, 280, 70);
    expect(title.width).toBeGreaterThan(600);
    expect(title.width).toBeLessThanOrEqual(1500);
    expect(title.left).toBeGreaterThan(5);
    expect(title.right).toBeLessThan(1505);
  }, RENDER_TIMEOUT_MS);

  it("keeps a very long name and event title inside the frame", async () => {
    const long = { ...values, name: "Bartholomew Alexander Montgomery-Fitzwilliam the Third of Somewhere", event: "W".repeat(150) };
    const jpeg = await renderDefaultCertificate(long);
    for (const [top, height] of [[520, 75], [760, 55]] as const) {
      const span = await inkSpan(jpeg, top, height);
      expect(span.left).toBeGreaterThan(5);
      expect(span.right).toBeLessThan(1505);
    }
  }, RENDER_TIMEOUT_MS);

  it("dates the certificate in the event's time zone", () => {
    // 20:00 UTC on 31 December is already 1 January in India.
    expect(values.issueDate).toBe("1 Jan 2027");
    expect(defaultCertificateSvg(values)).toContain("Issued 1 Jan 2027");
  });
});
