import { afterEach, describe, expect, it, vi } from "vitest";
import { hasPlainUploadPath, isOrganisationUploadUrl, isUploadedImageUrl, isUserUploadUrl, uploadKeyFromUrl } from "@/lib/uploadUrl";

const ORG = "clorg0000000000000000000";
const KEY = `organisations/${ORG}/event-crew/3f2b8c1e-9a4d-4c7b-8e21-0d5f6a7b8c9d.webp`;
const BASE = "https://events.example.test";

afterEach(() => vi.unstubAllEnvs());

describe("upload URL validation", () => {
  it("accepts the delivery URL of a stored upload, site-relative or on the public address", () => {
    vi.stubEnv("NEXT_PUBLIC_BASE_URL", `${BASE}/`);
    for (const value of [`/api/uploads/${KEY}`, `${BASE}/api/uploads/${KEY}`]) {
      expect(isUploadedImageUrl(value), value).toBe(true);
      expect(uploadKeyFromUrl(value), value).toBe(KEY);
      expect(isOrganisationUploadUrl(value, ORG, "event-crew"), value).toBe(true);
    }
    expect(isUserUploadUrl("/api/uploads/users/u1/profile-images/3f2b8c1e-9a4d-4c7b-8e21-0d5f6a7b8c9d.webp", "u1")).toBe(true);
  });

  it("keeps the owner and category checks", () => {
    expect(isOrganisationUploadUrl(`/api/uploads/${KEY}`, "another-org", "event-crew")).toBe(false);
    expect(isOrganisationUploadUrl(`/api/uploads/${KEY}`, ORG, "event-covers")).toBe(false);
    expect(isUserUploadUrl("/api/uploads/users/u2/profile-images/a.webp", "u1")).toBe(false);
  });

  it.each([
    `/api/uploads/organisations/${ORG}/event-crew/../../../../exports/account`,
    `/api/uploads/organisations/${ORG}/event-crew/../../../../exports/events/evt1/attendees?status=confirmed`,
    `/api/uploads/organisations/${ORG}/event-crew/./a.webp`,
    `/api/uploads/${KEY}?download=1`,
    `/api/uploads/${KEY}#x`,
    `/api/uploads/organisations/${ORG}/event-crew/%2e%2e/%2e%2e/%2e%2e/%2e%2e/exports/account`,
    `/api/uploads/organisations/${ORG}/event-crew\\..\\..\\a.webp`,
    `/api/uploads/organisations/${ORG}/event-crew//a.webp`,
    `/api/uploads/organisations/${ORG}/event-crew/a.webp/`,
    `/api/uploads/organisations/${ORG}/event-crew/a b.webp`,
    "/api/uploads/",
    "/api/uploadsX/a.webp",
    "//evil.example/api/uploads/a.webp",
    `${BASE}.evil.example/api/uploads/${KEY}`,
    `https://evil.example/api/uploads/${KEY}`,
    `${BASE}/api/uploads/organisations/${ORG}/event-crew/../../../../exports/account`,
    `${BASE}/api/uploads/${KEY}?x=1`,
    `javascript:alert(1)//api/uploads/${KEY}`,
  ])("refuses %s", (value) => {
    vi.stubEnv("NEXT_PUBLIC_BASE_URL", BASE);
    expect(isUploadedImageUrl(value)).toBe(false);
    expect(uploadKeyFromUrl(value)).toBeNull();
    expect(isOrganisationUploadUrl(value, ORG, "event-crew")).toBe(false);
  });

  it("refuses absolute URLs when no public address is configured", () => {
    vi.stubEnv("NEXT_PUBLIC_BASE_URL", "");
    expect(isUploadedImageUrl(`${BASE}/api/uploads/${KEY}`)).toBe(false);
    expect(isOrganisationUploadUrl(`https://evil.example/api/uploads/${KEY}`, ORG, "event-crew")).toBe(false);
  });
});

describe("hasPlainUploadPath (stored values)", () => {
  it("accepts an upload path under any origin, so a domain change keeps stored images", () => {
    expect(hasPlainUploadPath(`/api/uploads/${KEY}`)).toBe(true);
    expect(hasPlainUploadPath(`https://old-domain.example/api/uploads/${KEY}`)).toBe(true);
    expect(hasPlainUploadPath(`http://localhost:3000/api/uploads/${KEY}`)).toBe(true);
  });

  it("refuses anything whose path is not a plain upload path", () => {
    for (const value of [
      "/api/uploads/x/../../exports/account",
      "/api/uploads/x/%2e%2e/exports/account",
      "/api/uploads/x\\..\\exports",
      `/api/uploads/${KEY}?x=1`,
      `/api/uploads/${KEY}#f`,
      "/api/exports/account",
      `//evil.example/api/uploads/${KEY}`,
      `https://user@evil.example/api/uploads/${KEY}`,
      `javascript:alert(1)//api/uploads/${KEY}`,
      "",
    ]) {
      expect(hasPlainUploadPath(value), value).toBe(false);
    }
  });
});
