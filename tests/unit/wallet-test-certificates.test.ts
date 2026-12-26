import crypto from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { makeWalletTestCertificates } from "@/tests/helpers/walletTestCertificates";

afterEach(() => {
  vi.restoreAllMocks();
});

// The wallet tests build certificates with a random serial; one starting with
// a zero byte must still be a valid (minimal) DER integer, or the suite flakes.
it("builds parseable test certificates when the random serial starts with zero bytes", () => {
  const randomBytes = crypto.randomBytes;
  vi.spyOn(crypto, "randomBytes").mockImplementation(((size: number) => {
    const bytes = randomBytes(size);
    if (size === 12) {
      bytes[0] = 0;
      bytes[1] = 0x10;
    }
    return bytes;
  }) as typeof crypto.randomBytes);
  const certs = makeWalletTestCertificates();
  expect(() => new crypto.X509Certificate(certs.certificatePem)).not.toThrow();
  expect(() => new crypto.X509Certificate(certs.caPem)).not.toThrow();
});
