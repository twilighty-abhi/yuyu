import { describe, expect, it } from "vitest";
import { hasVerifiedGoogleEmail, isGoogleAuthoritativeEmail } from "@/lib/googleAuth";

describe("isGoogleAuthoritativeEmail", () => {
  it("accepts Gmail addresses and Workspace accounts whose hosted domain is the email's domain", () => {
    expect(isGoogleAuthoritativeEmail({ email: "person@gmail.com", email_verified: true })).toBe(true);
    expect(isGoogleAuthoritativeEmail({ email: " Person@GoogleMail.com ", email_verified: true })).toBe(true);
    expect(isGoogleAuthoritativeEmail({ email: "person@example.org", email_verified: true, hd: "example.org" })).toBe(true);
    expect(isGoogleAuthoritativeEmail({ email: "person@Example.org", email_verified: true, hd: "EXAMPLE.ORG" })).toBe(true);
  });

  it("refuses every other address, even with email_verified", () => {
    expect(isGoogleAuthoritativeEmail({ email: "person@example.org", email_verified: true })).toBe(false);
    expect(isGoogleAuthoritativeEmail({ email: "person@example.org", email_verified: true, hd: "other.example" })).toBe(false);
    expect(isGoogleAuthoritativeEmail({ email: "person@sub.example.org", email_verified: true, hd: "example.org" })).toBe(false);
    expect(isGoogleAuthoritativeEmail({ email: "person@example.org", email_verified: true, hd: "" })).toBe(false);
    expect(isGoogleAuthoritativeEmail({ email: "person@example.org", email_verified: true, hd: ["example.org"] })).toBe(false);
    // Look-alike domains and a Gmail-looking local part are not Gmail.
    expect(isGoogleAuthoritativeEmail({ email: "person@gmail.com.example.org", email_verified: true })).toBe(false);
    expect(isGoogleAuthoritativeEmail({ email: "gmail.com@example.org", email_verified: true })).toBe(false);
    expect(isGoogleAuthoritativeEmail({ email: "person@notgmail.com", email_verified: true })).toBe(false);
  });

  it("refuses unverified, malformed or missing claims", () => {
    expect(isGoogleAuthoritativeEmail({ email: "person@gmail.com", email_verified: false })).toBe(false);
    expect(isGoogleAuthoritativeEmail({ email: "person@gmail.com", email_verified: "true" })).toBe(false);
    expect(isGoogleAuthoritativeEmail({ email: "person@gmail.com" })).toBe(false);
    expect(isGoogleAuthoritativeEmail({ email: "@gmail.com", email_verified: true })).toBe(false);
    expect(isGoogleAuthoritativeEmail({ email: "gmail.com", email_verified: true })).toBe(false);
    expect(isGoogleAuthoritativeEmail({ email: "person@", email_verified: true, hd: "" })).toBe(false);
    expect(isGoogleAuthoritativeEmail({ email: 42, email_verified: true, hd: "example.org" })).toBe(false);
    expect(isGoogleAuthoritativeEmail(null)).toBe(false);
    expect(isGoogleAuthoritativeEmail(undefined)).toBe(false);
  });
});

describe("hasVerifiedGoogleEmail", () => {
  it("accepts only an explicit verified-email claim", () => {
    expect(hasVerifiedGoogleEmail({ email: "person@example.com", email_verified: true })).toBe(true);
    expect(hasVerifiedGoogleEmail({ email: "person@example.com", email_verified: false })).toBe(false);
    expect(hasVerifiedGoogleEmail({ email: "person@example.com" })).toBe(false);
    expect(hasVerifiedGoogleEmail(null)).toBe(false);
  });
});
