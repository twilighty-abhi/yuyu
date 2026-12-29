import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { formatGcmValue, gcmDecrypt, gcmEncrypt, parseGcmValue } from "@/lib/aesGcm";

/*
 * AES-GCM hygiene (lib/aesGcm.ts): the tag length is pinned to 16 bytes on
 * every cipher and decipher, so a stored tag cut short is refused rather
 * than checked against fewer bits, and associated data binds a value to
 * where it was written.
 */

const ROOT = path.resolve(__dirname, "../..");

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sourceFiles(full);
    return /\.(ts|tsx|mjs|js)$/.test(entry.name) ? [full] : [];
  });
}

describe("AES-GCM helper", () => {
  const key = crypto.randomBytes(32);

  it("round-trips, with and without associated data", () => {
    const plain = gcmDecrypt(key, gcmEncrypt(key, "secret")).toString("utf8");
    expect(plain).toBe("secret");
    const bound = gcmEncrypt(key, "secret", "purpose:a");
    expect(gcmDecrypt(key, bound, "purpose:a").toString("utf8")).toBe("secret");
    expect(() => gcmDecrypt(key, bound, "purpose:b")).toThrow();
    expect(() => gcmDecrypt(key, bound)).toThrow();
  });

  it("refuses a tag or IV of the wrong length", () => {
    const parts = gcmEncrypt(key, "secret");
    expect(parts.tag).toHaveLength(16);
    for (const length of [4, 8, 12, 13, 15]) {
      expect(() => gcmDecrypt(key, { ...parts, tag: parts.tag.subarray(0, length) })).toThrow(/tag length/);
    }
    expect(() => gcmDecrypt(key, { ...parts, iv: Buffer.concat([parts.iv, Buffer.alloc(4)]) })).toThrow(/IV length/);
  });

  it("formats and parses the four-part form", () => {
    const value = formatGcmValue("v9", gcmEncrypt(key, "secret"));
    const parsed = parseGcmValue(value);
    expect(parsed?.version).toBe("v9");
    expect(gcmDecrypt(key, parsed!.parts).toString("utf8")).toBe("secret");
    expect(parseGcmValue("v1.a.b")).toBeNull();
    expect(parseGcmValue("v1.a.b.c.d")).toBeNull();
    expect(parseGcmValue("v1..b.c")).toBeNull();
  });

  it("is the only way the application creates a GCM cipher without a pinned tag length", () => {
    const offenders: string[] = [];
    for (const dir of ["lib", "app", "scripts", "components"]) {
      for (const file of sourceFiles(path.join(ROOT, dir))) {
        const lines = fs.readFileSync(file, "utf8").split("\n");
        lines.forEach((line, index) => {
          if (/create(De)?cipheriv\(\s*["'`]aes-\d+-gcm/.test(line) && !line.includes("authTagLength")) offenders.push(`${path.relative(ROOT, file)}:${index + 1}`);
        });
      }
    }
    expect(offenders).toEqual([]);
  });
});
