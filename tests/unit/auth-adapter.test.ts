import { beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ find: vi.fn(), link: vi.fn(), audit: vi.fn() }));
vi.mock("@/lib/audit", () => ({ recordAuditEvent: mocks.audit }));
vi.mock("@/lib/db", () => ({ prisma: { user: { findUnique: mocks.find } } }));
vi.mock("@auth/prisma-adapter", () => ({ PrismaAdapter: () => ({ linkAccount: mocks.link }) }));
import { authAdapter } from "@/lib/authAdapter";

/** An ID token as Auth.js hands it to the adapter (already validated; only the claims matter here). */
function idToken(claims: object) {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "RS256", typ: "JWT" })}.${part(claims)}.synthetic-signature`;
}
const googleAccount = (claims: object | null) => ({
  userId: "u", type: "oidc" as const, provider: "google", providerAccountId: "g",
  access_token: "synthetic-access", refresh_token: "synthetic-refresh",
  ...(claims ? { id_token: idToken(claims) } : {}),
});

beforeEach(() => vi.clearAllMocks());
it("rejects unverified password identities at the adapter linking lookup", async () => {
  mocks.find.mockResolvedValue({ email: "person@example.test", passwordHash: "hash", emailVerified: null });
  await expect(authAdapter.getUserByEmail!("PERSON@example.test")).rejects.toThrow();
});
it("returns only identity fields for verified users", async () => {
  mocks.find.mockResolvedValue({ id: "u", email: "person@example.test", emailVerified: new Date(), passwordHash: "hash", mfaSecretEncrypted: "secret" });
  const user = await authAdapter.getUserByEmail!("person@example.test");
  expect(user).not.toHaveProperty("passwordHash");
  expect(user).not.toHaveProperty("mfaSecretEncrypted");
});
it("does not persist Google bearer tokens", async () => {
  mocks.find.mockResolvedValue({ email: "person@example.test" });
  await authAdapter.linkAccount!(googleAccount({ email: "Person@Example.test", email_verified: true }));
  expect(mocks.link).toHaveBeenCalledWith({ userId: "u", type: "oidc", provider: "google", providerAccountId: "g" });
  expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: "GOOGLE_ACCOUNT_LINKED", actorUserId: "u", targetId: "u" }));
});
it("never links a Google identity whose email is not the target account's email", async () => {
  // Auth.js links to the session user when the callback carries a session cookie.
  mocks.find.mockResolvedValue({ email: "victim@example.test" });
  await expect(authAdapter.linkAccount!(googleAccount({ email: "mallory@example.test", email_verified: true }))).rejects.toThrow();
  expect(mocks.link).not.toHaveBeenCalled();
  expect(mocks.audit).not.toHaveBeenCalled();
});
it("refuses to link without a verified email claim", async () => {
  mocks.find.mockResolvedValue({ email: "person@example.test" });
  await expect(authAdapter.linkAccount!(googleAccount({ email: "person@example.test", email_verified: false }))).rejects.toThrow();
  await expect(authAdapter.linkAccount!(googleAccount({ email: "person@example.test" }))).rejects.toThrow();
  await expect(authAdapter.linkAccount!(googleAccount(null))).rejects.toThrow();
  await expect(authAdapter.linkAccount!({ ...googleAccount(null), id_token: "not-a-jwt" })).rejects.toThrow();
  expect(mocks.link).not.toHaveBeenCalled();
});
it("refuses to link to a missing user", async () => {
  mocks.find.mockResolvedValue(null);
  await expect(authAdapter.linkAccount!(googleAccount({ email: "person@example.test", email_verified: true }))).rejects.toThrow();
  expect(mocks.link).not.toHaveBeenCalled();
});
