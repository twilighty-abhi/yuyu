import crypto from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { emailKey, emailKeyOrNull, emailKeysConfigured, isEmailKeyShape, normaliseEmailAddress } from "@/lib/email/emailKey";
import { createUnsubscribeToken, isUnsubscribeTokenShape, readUnsubscribeToken, type UnsubscribeScope } from "@/lib/email/unsubscribeToken";
import { emailPreferencesPath, unsubscribeLinksFor, withUnsubscribeFooter } from "@/lib/email/unsubscribeLinks";

/*
 * Email keys, unsubscribe tokens and links (docs/EMAIL_PREFERENCES.md): the
 * key is a domain-separated HMAC of the normalised address; the token is
 * authenticated, versioned, never expires and reveals nothing; links need an
 * absolute public address.
 */

const KEY_A = Buffer.alloc(32, 7).toString("base64");
const KEY_B = Buffer.alloc(32, 9).toString("base64");

beforeEach(() => {
  vi.stubEnv("MFA_ENCRYPTION_KEY", KEY_A);
  vi.stubEnv("NEXT_PUBLIC_BASE_URL", "https://events.example.test");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const scope = (overrides: Partial<UnsubscribeScope> = {}): UnsubscribeScope => ({
  emailKey: emailKey("guest@example.test"),
  organisationId: "org_cl0rg1234567890abcdefgh",
  eventId: "evt_cl0ev1234567890abcdefgh",
  category: "event_messages",
  ...overrides,
});

describe("email keys", () => {
  it("is the same for the same address however it is typed", () => {
    expect(emailKey("  Guest@Example.TEST ")).toBe(emailKey("guest@example.test"));
    expect(normaliseEmailAddress(" A@B.C ")).toBe("a@b.c");
  });

  it("keeps plus tags and dots: another spelling may be another mailbox", () => {
    expect(emailKey("guest+news@example.test")).not.toBe(emailKey("guest@example.test"));
    expect(emailKey("g.uest@gmail.com")).not.toBe(emailKey("guest@gmail.com"));
  });

  it("is 43 base64url characters and never contains the address", () => {
    const key = emailKey("guest@example.test");
    expect(isEmailKeyShape(key)).toBe(true);
    expect(key).not.toContain("guest");
  });

  it("is domain-separated from the raw key and from other uses of MFA_ENCRYPTION_KEY", () => {
    const raw = crypto.createHmac("sha256", Buffer.from(KEY_A, "base64")).update("guest@example.test").digest("base64url");
    const plainSha = crypto.createHash("sha256").update("guest@example.test").digest("base64url");
    expect(emailKey("guest@example.test")).not.toBe(raw);
    expect(emailKey("guest@example.test")).not.toBe(plainSha);
  });

  it("changes with the instance key, so another instance's keys match nothing", () => {
    const first = emailKey("guest@example.test");
    vi.stubEnv("MFA_ENCRYPTION_KEY", KEY_B);
    expect(emailKey("guest@example.test")).not.toBe(first);
  });

  it("is off without a key and an error with a malformed one", () => {
    vi.stubEnv("MFA_ENCRYPTION_KEY", "");
    expect(emailKeysConfigured()).toBe(false);
    expect(emailKeyOrNull("guest@example.test")).toBeNull();
    expect(() => emailKey("guest@example.test")).toThrow(/MFA_ENCRYPTION_KEY/);
    vi.stubEnv("MFA_ENCRYPTION_KEY", "not-base64-32-bytes");
    expect(emailKeysConfigured()).toBe(true);
    expect(() => emailKey("guest@example.test")).toThrow(/MFA_ENCRYPTION_KEY/);
  });
});

describe("unsubscribe tokens", () => {
  it("round-trips an event scope with its issue time", () => {
    const now = new Date("2030-05-01T10:00:00Z");
    const token = createUnsubscribeToken(scope(), now);
    expect(isUnsubscribeTokenShape(token)).toBe(true);
    expect(token.startsWith("u1.")).toBe(true);
    expect(readUnsubscribeToken(token)).toEqual({ ...scope(), issuedAt: now });
  });

  it("round-trips an organisation-wide scope, and never carries an event for organisation announcements", () => {
    expect(readUnsubscribeToken(createUnsubscribeToken(scope({ eventId: null })))).toMatchObject({ eventId: null, category: "event_messages" });
    expect(readUnsubscribeToken(createUnsubscribeToken(scope({ category: "org_announcements" })))).toMatchObject({ eventId: null, category: "org_announcements" });
  });

  it("reveals nothing: neither the key nor the ids appear in the token", () => {
    const token = createUnsubscribeToken(scope());
    const decoded = Buffer.from(token.slice(3), "base64url").toString("latin1");
    for (const value of [scope().emailKey, scope().organisationId, scope().eventId!]) {
      expect(token).not.toContain(value);
      expect(decoded).not.toContain(value);
    }
  });

  it("differs on every call and every one stays valid (no expiry, no stored row)", () => {
    const first = createUnsubscribeToken(scope(), new Date("2020-01-01T00:00:00Z"));
    const second = createUnsubscribeToken(scope());
    expect(first).not.toBe(second);
    expect(readUnsubscribeToken(first)).not.toBeNull();
    expect(readUnsubscribeToken(second)).not.toBeNull();
  });

  it("stays short enough for a URL path", () => {
    expect(createUnsubscribeToken(scope({ organisationId: "o".repeat(64), eventId: "e".repeat(64) })).length).toBeLessThan(400);
  });

  it("refuses an altered token", () => {
    const token = createUnsubscribeToken(scope());
    for (const index of [3, 10, Math.floor(token.length / 2), token.length - 1]) {
      const flipped = token.slice(0, index) + (token[index] === "A" ? "B" : "A") + token.slice(index + 1);
      expect(readUnsubscribeToken(flipped)).toBeNull();
    }
    expect(readUnsubscribeToken(token.slice(0, -4))).toBeNull();
  });

  it("refuses a non-canonical spelling of a valid token", () => {
    // When the bytes don't fill whole base64 groups, the last character has
    // unused low bits; setting one must not give a second valid spelling.
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let checked = 0;
    for (const eventId of ["evt_a", "evt_ab", "evt_abc"]) {
      const token = createUnsubscribeToken(scope({ eventId }));
      if ((token.length - 3) % 4 === 0) continue;
      const respelled = token.slice(0, -1) + alphabet[alphabet.indexOf(token.at(-1)!) ^ 1]!;
      expect(readUnsubscribeToken(token)).not.toBeNull();
      expect(readUnsubscribeToken(respelled)).toBeNull();
      checked += 1;
    }
    expect(checked).toBeGreaterThan(0);
  });

  it("refuses a token made with another instance key", () => {
    const token = createUnsubscribeToken(scope());
    vi.stubEnv("MFA_ENCRYPTION_KEY", KEY_B);
    expect(readUnsubscribeToken(token)).toBeNull();
  });

  it("refuses anything that is not a token", () => {
    for (const value of [undefined, null, 42, "", "u1.", "u2." + "A".repeat(80), "u1." + "A".repeat(80), "u1." + "%".repeat(80), "u1." + "A".repeat(601), `u1.${"A".repeat(40)}\u0000`]) {
      expect(readUnsubscribeToken(value)).toBeNull();
    }
  });

  it("refuses a well-encrypted payload that is not a valid scope", () => {
    // Built with the real cipher and subkey derivation, but with an unknown category.
    const key = Buffer.from(crypto.hkdfSync("sha256", Buffer.from(KEY_A, "base64"), Buffer.alloc(0), "yuyu-email-unsubscribe-token-v1", 32));
    const encrypt = (payload: unknown) => {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(Buffer.from("yuyu-unsubscribe-token:u1"));
      const body = Buffer.concat([cipher.update(JSON.stringify(payload)), cipher.final()]);
      return `u1.${Buffer.concat([iv, body, cipher.getAuthTag()]).toString("base64url")}`;
    };
    const good = { k: scope().emailKey, o: "org1", c: "e", t: 1 };
    expect(readUnsubscribeToken(encrypt(good))).not.toBeNull();
    expect(readUnsubscribeToken(encrypt({ ...good, c: "x" }))).toBeNull();
    expect(readUnsubscribeToken(encrypt({ ...good, k: "short" }))).toBeNull();
    expect(readUnsubscribeToken(encrypt({ ...good, extra: 1 }))).toBeNull();
    expect(readUnsubscribeToken(encrypt({ ...good, c: "o", e: "evt1" }))).toBeNull();
    expect(readUnsubscribeToken(encrypt({ ...good, o: "../x" }))).toBeNull();
  });
});

describe("unsubscribe links", () => {
  it("builds the RFC 8058 headers and the preferences page link", () => {
    const links = unsubscribeLinksFor(scope())!;
    expect(links.oneClickUrl).toMatch(/^https:\/\/events\.example\.test\/api\/email\/unsubscribe\?token=u1\.[A-Za-z0-9_-]+$/);
    expect(links.preferencesUrl).toMatch(/^https:\/\/events\.example\.test\/email\/preferences\/u1\.[A-Za-z0-9_-]+$/);
    expect(links.headers).toEqual({ "List-Unsubscribe": `<${links.oneClickUrl}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" });
    const token = new URL(links.oneClickUrl).searchParams.get("token");
    expect(readUnsubscribeToken(token)).toMatchObject(scope());
    expect(emailPreferencesPath("u1.abc")).toBe("/email/preferences/u1.abc");
  });

  it("makes no links without an absolute public address or a key", () => {
    const keyed = scope();
    vi.stubEnv("NEXT_PUBLIC_BASE_URL", "");
    expect(unsubscribeLinksFor(keyed)).toBeNull();
    vi.stubEnv("NEXT_PUBLIC_BASE_URL", "not a url");
    expect(unsubscribeLinksFor(keyed)).toBeNull();
    vi.stubEnv("NEXT_PUBLIC_BASE_URL", "https://events.example.test");
    vi.stubEnv("MFA_ENCRYPTION_KEY", "");
    expect(unsubscribeLinksFor(keyed)).toBeNull();
  });

  it("refuses plain http in production", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("NEXT_PUBLIC_BASE_URL", "http://events.example.test");
    expect(unsubscribeLinksFor(scope())).toBeNull();
    vi.stubEnv("NEXT_PUBLIC_BASE_URL", "https://events.example.test/");
    expect(unsubscribeLinksFor(scope())?.preferencesUrl).toMatch(/^https:\/\/events\.example\.test\/email\//);
  });

  it("adds the footer line before </body> only when the email has no link of its own", () => {
    const links = unsubscribeLinksFor(scope())!;
    const plain = withUnsubscribeFooter({ subject: "s", html: "<html><body><p>Hi</p></body></html>", text: "Hi" }, links);
    expect(plain.html).toMatch(/<p>Hi<\/p><p [^>]*>Don't want these emails\? <a href="https:\/\/events\.example\.test\/email\/preferences\/u1\.[^"]+"[^>]*>Unsubscribe or change your email preferences<\/a>\.<\/p><\/body><\/html>$/);
    expect(plain.text).toBe(`Hi\n\nDon't want these emails? Unsubscribe or change your email preferences: ${links.preferencesUrl}`);
    expect(plain.subject).toBe("s");

    const designed = { subject: "s", html: `<html><body><a href="${links.preferencesUrl}">Stop</a></body></html>`, text: `Stop (${links.preferencesUrl})` };
    expect(withUnsubscribeFooter(designed, links)).toEqual(designed);

    const fragment = withUnsubscribeFooter({ html: "<p>No body tag</p>", text: "x" }, links);
    expect(fragment.html.startsWith("<p>No body tag</p><p ")).toBe(true);
  });

  it("leaves an email unchanged without links", () => {
    const email = { html: "<p>x</p>", text: "x" };
    expect(withUnsubscribeFooter(email, null)).toBe(email);
  });
});
