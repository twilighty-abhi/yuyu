import { describe, expect, it } from "vitest";
import sharp from "sharp";
import { CERTIFICATE_ASSET_DERIVATIVE, CERTIFICATE_BACKGROUND_DERIVATIVE, createSafeWebpDerivative, validateEventCoverImage } from "@/lib/imageValidation";
import { cpuMsAsync } from "../helpers/cpuTime";

describe("image validation", () => {
  it("uses binary content, decodes under a pixel limit, and re-encodes a metadata-free WebP", async () => {
    const png = await sharp({
      create: { width: 32, height: 24, channels: 4, background: { r: 20, g: 40, b: 60, alpha: 1 } },
    }).png().toBuffer();
    const polyglotTail = Buffer.from("<script>alert(1)</script>");
    const file = new File([png, polyglotTail], "misleading.jpg", { type: "image/jpeg" });

    await expect(validateEventCoverImage(file)).resolves.toMatchObject({ contentType: "image/png", width: 32, height: 24 });
    const result = await createSafeWebpDerivative(file, { width: 16, height: 16, fit: "inside" });
    expect(result).not.toHaveProperty("error");
    if ("error" in result) return;
    const metadata = await sharp(result.body).metadata();
    expect(metadata).toMatchObject({ format: "webp", width: 16, height: 12 });
    expect(result.body.includes(polyglotTail)).toBe(false);
  });

  it("rejects a signature-only image advertising more than 25 megapixels", async () => {
    const bytes = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
    bytes.writeUInt32BE(6000, 16);
    bytes.writeUInt32BE(5000, 20);
    const result = await validateEventCoverImage(new File([bytes], "bomb.png", { type: "image/png" }));
    expect(result).toHaveProperty("error");
  });

  it("reads real sizes from lossy and lossless WebP, like a browser-exported cover", async () => {
    const lossy = await sharp({ create: { width: 1680, height: 735, channels: 3, background: "#e5484d" } }).webp({ quality: 90 }).toBuffer();
    const lossless = await sharp({ create: { width: 1200, height: 1200, channels: 3, background: "#4f46e5" } }).webp({ lossless: true }).toBuffer();
    expect(lossy.subarray(12, 16).toString()).toBe("VP8 ");
    expect(lossless.subarray(12, 16).toString()).toBe("VP8L");

    await expect(validateEventCoverImage(new File([lossy], "cover.webp", { type: "image/webp" }))).resolves.toMatchObject({ contentType: "image/webp", width: 1680, height: 735 });
    await expect(validateEventCoverImage(new File([lossless], "cover.webp", { type: "image/webp" }))).resolves.toMatchObject({ width: 1200, height: 1200 });
    const derivative = await createSafeWebpDerivative(new File([lossy], "cover.webp", { type: "image/webp" }), { width: 2400, height: 2400, fit: "inside" });
    expect(derivative).not.toHaveProperty("error");
  });

  it("encodes a large, detailed certificate background cheaply and at no more than A4 print size", async () => {
    // High-entropy 25 MP input: lossless encoding of this took 10-14 s of the
    // shared libuv pool per upload, stalling file and DNS work for everyone.
    // Measured in CPU time, not wall time: in a full parallel run on a busy
    // machine the same encode waited past a 4 s wall-clock bound while using
    // no more CPU. Lossy, it takes about 1.3 s alone.
    const raw = Buffer.alloc(5000 * 5000 * 3);
    for (let i = 0; i < raw.length; i += 1) raw[i] = (i * 2654435761) >>> 24;
    const jpeg = await sharp(raw, { raw: { width: 5000, height: 5000, channels: 3 } }).jpeg({ quality: 20 }).toBuffer();
    const { value: result, ms } = await cpuMsAsync(() => createSafeWebpDerivative(new File([jpeg], "background.jpg", { type: "image/jpeg" }), CERTIFICATE_BACKGROUND_DERIVATIVE));
    expect(result).not.toHaveProperty("error");
    if ("error" in result) return;
    const metadata = await sharp(result.body).metadata();
    expect(Math.max(metadata.width ?? 0, metadata.height ?? 0)).toBeLessThanOrEqual(3508);
    // Lossy WebP ("VP8 "), not lossless ("VP8L").
    expect(result.body.subarray(12, 16).toString()).toBe("VP8 ");
    expect(ms).toBeLessThan(8000);
  }, 60_000);

  it("keeps certificate layers small and their transparency", async () => {
    const png = await sharp({ create: { width: 3000, height: 1000, channels: 4, background: { r: 200, g: 0, b: 0, alpha: 0.5 } } }).png().toBuffer();
    const result = await createSafeWebpDerivative(new File([png], "seal.png", { type: "image/png" }), CERTIFICATE_ASSET_DERIVATIVE);
    expect(result).not.toHaveProperty("error");
    if ("error" in result) return;
    expect(await sharp(result.body).metadata()).toMatchObject({ width: 2000, height: 667, hasAlpha: true });
  });

  it("never upscales a small crew photo", async () => {
    const png = await sharp({ create: { width: 64, height: 48, channels: 3, background: "#336699" } }).png().toBuffer();
    const result = await createSafeWebpDerivative(new File([png], "tiny.png", { type: "image/png" }), { width: 1200, height: 1200, fit: "cover", position: "attention", withoutEnlargement: true });
    expect(result).not.toHaveProperty("error");
    if ("error" in result) return;
    const metadata = await sharp(result.body).metadata();
    expect(Math.max(metadata.width ?? 0, metadata.height ?? 0)).toBeLessThanOrEqual(64);
  });
});
