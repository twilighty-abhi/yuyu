import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ findCredential: vi.fn(), updateMany: vi.fn(), audit: vi.fn(), hit: vi.fn() }));
vi.mock("@/lib/db", () => ({
  prisma: {
    apiCredential: { findUnique: mocks.findCredential, updateMany: mocks.updateMany },
  },
}));
vi.mock("@/lib/audit", () => ({ recordAuditEvent: mocks.audit }));
vi.mock("@/lib/rateLimit", () => ({ recordRateLimitHit: mocks.hit }));

import {
  authenticateApiCredential,
  generateApiCredential,
  hashApiSecret,
  parseApiCredential,
} from "@/lib/api/v1/credentials";

beforeEach(() => vi.clearAllMocks());

describe("API credentials", () => {
  it("generates a parseable high-entropy bearer value without embedding the hash", () => {
    const generated = generateApiCredential("cr1234567890abcdef");
    const parsed = parseApiCredential(`Bearer ${generated.token}`);
    expect(parsed).toMatchObject({ credentialId: "cr1234567890abcdef" });
    expect(parsed?.secret).toHaveLength(43);
    expect(generated.secretHash).toEqual(hashApiSecret(parsed!.secret));
    expect(generated.token).not.toContain(generated.secretHash.toString("hex"));
    expect(parseApiCredential(`bearer ${generated.token}`)).toEqual(parsed);
  });

  it.each([null, "", "Basic abc", "Bearer malformed", "Bearer yuyu_v1_bad.short"])(
    "rejects malformed authorization: %s",
    (value) => expect(parseApiCredential(value)).toBeNull(),
  );

  it("authenticates an active, unexpired credential and returns tenant scopes", async () => {
    const secret = "a".repeat(43);
    mocks.findCredential.mockResolvedValue({
      id: "cr1234567890abcdef",
      secretHash: hashApiSecret(secret),
      revokedAt: null,
      expiresAt: new Date(Date.now() + 60_000),
      lastUsedAt: null,
      apiClient: { id: "client_1", organisationId: "org_1", status: "ACTIVE", scopes: [{ scope: "events:read" }] },
    });
    const context = await authenticateApiCredential(`Bearer yuyu_v1_cr1234567890abcdef.${secret}`);
    expect(context).toMatchObject({ apiClientId: "client_1", credentialId: "cr1234567890abcdef", organisationId: "org_1" });
    expect(context?.scopes.has("events:read")).toBe(true);
  });

  it.each([
    { revokedAt: new Date(), expiresAt: null, status: "ACTIVE" },
    { revokedAt: null, expiresAt: new Date(Date.now() - 60_000), status: "ACTIVE" },
    { revokedAt: null, expiresAt: null, status: "DISABLED" },
  ])("rejects revoked, expired, and disabled credentials", async (state) => {
    const secret = "b".repeat(43);
    mocks.findCredential.mockResolvedValue({
      id: "cr1234567890abcdef",
      secretHash: hashApiSecret(secret),
      revokedAt: state.revokedAt,
      expiresAt: state.expiresAt,
      lastUsedAt: null,
      apiClient: { id: "client_1", organisationId: "org_1", status: state.status, scopes: [] },
    });
    await expect(authenticateApiCredential(`Bearer yuyu_v1_cr1234567890abcdef.${secret}`)).resolves.toBeNull();
  });

  describe("a wrong secret for an existing credential", () => {
    const stored = (secret: string) => ({
      id: "cr1234567890abcdef",
      secretHash: hashApiSecret(secret),
      revokedAt: null,
      expiresAt: null,
      lastUsedAt: null,
      apiClient: { id: "client_1", organisationId: "org_1", status: "ACTIVE", scopes: [] },
    });

    it("counts per credential and audits the first failure of each window, with ids only", async () => {
      mocks.findCredential.mockResolvedValue(stored("c".repeat(43)));
      mocks.hit.mockResolvedValueOnce({ count: 1, max: 10 }).mockResolvedValueOnce({ count: 2, max: 10 });
      const wrong = `Bearer yuyu_v1_cr1234567890abcdef.${"d".repeat(43)}`;
      await expect(authenticateApiCredential(wrong)).resolves.toBeNull();
      await expect(authenticateApiCredential(wrong)).resolves.toBeNull();
      expect(mocks.hit).toHaveBeenCalledTimes(2);
      expect(mocks.hit).toHaveBeenCalledWith("apiCredentialFailure", "cr1234567890abcdef");
      expect(mocks.audit).toHaveBeenCalledTimes(1);
      expect(mocks.audit).toHaveBeenCalledWith({ action: "API_CREDENTIAL_AUTH_FAILED", organisationId: "org_1", targetType: "ApiCredential", targetId: "cr1234567890abcdef", metadata: { apiClientId: "client_1" } });
      expect(JSON.stringify(mocks.audit.mock.calls)).not.toContain("d".repeat(43));
    });

    it("never refuses the right secret because of earlier failures", async () => {
      const secret = "e".repeat(43);
      mocks.findCredential.mockResolvedValue(stored(secret));
      await expect(authenticateApiCredential(`Bearer yuyu_v1_cr1234567890abcdef.${secret}`)).resolves.toMatchObject({ credentialId: "cr1234567890abcdef" });
      expect(mocks.hit).not.toHaveBeenCalled();
    });

    it("adds no lookup or count for malformed tokens or unknown ids", async () => {
      await expect(authenticateApiCredential("Bearer yuyu_v1_bad.short")).resolves.toBeNull();
      expect(mocks.findCredential).not.toHaveBeenCalled();
      mocks.findCredential.mockResolvedValue(null);
      await expect(authenticateApiCredential(`Bearer yuyu_v1_unknown123.${"f".repeat(43)}`)).resolves.toBeNull();
      expect(mocks.hit).not.toHaveBeenCalled();
      expect(mocks.audit).not.toHaveBeenCalled();
    });

    it("still answers 401 when counting fails", async () => {
      mocks.findCredential.mockResolvedValue(stored("c".repeat(43)));
      mocks.hit.mockRejectedValue(new Error("redis down"));
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      await expect(authenticateApiCredential(`Bearer yuyu_v1_cr1234567890abcdef.${"d".repeat(43)}`)).resolves.toBeNull();
      warn.mockRestore();
    });
  });
});
