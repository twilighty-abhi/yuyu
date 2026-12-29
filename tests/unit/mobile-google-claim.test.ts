import { beforeEach, describe, expect, it, vi } from "vitest";

/*
 * POST /api/mobile/v1/auth/google: a Google ID token yields at most one app
 * session, and an attempt that issues none gives the token back, so the app
 * can present the same token again (lib/googleSignIn.ts).
 */

const mocks = vi.hoisted(() => ({
  counts: new Map<string, number>(),
  evaluate: vi.fn(), complete: vi.fn(), issue: vi.fn(), sessionDto: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ prisma: {} }));
vi.mock("@/lib/opsAlerts", () => ({ logOpsError: vi.fn() }));
vi.mock("@/lib/instanceSettings", () => ({ getGoogleSsoSettings: vi.fn(), isNewUserRegistrationEnabled: vi.fn() }));
vi.mock("@/lib/rateLimit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/rateLimit")>()),
  checkRateLimitById: async () => true,
  recordRateLimitHit: async (bucket: string, id: string) => {
    const key = `${bucket}:${id}`;
    const count = (mocks.counts.get(key) ?? 0) + 1;
    mocks.counts.set(key, count);
    return { count, max: 1 };
  },
  releaseRateLimitHit: async (bucket: string, id: string) => {
    const key = `${bucket}:${id}`;
    mocks.counts.set(key, Math.max(0, (mocks.counts.get(key) ?? 0) - 1));
  },
}));
vi.mock("@/lib/googleSignIn", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/googleSignIn")>()),
  getMobileGoogleConfig: async () => ({ webClientId: "web.apps", mobileClientIds: ["android.apps"] }),
  verifyGoogleIdToken: async (idToken: string) => ({ sub: "google-sub", email: "ada@example.test", emailAuthoritative: true, name: null, picture: null, tokenId: `id-${idToken}` }),
  evaluateGoogleSignIn: mocks.evaluate,
  completeGoogleSignIn: mocks.complete,
}));
vi.mock("@/lib/mobileAuth", () => ({ issueMobileSession: mocks.issue }));
vi.mock("@/lib/mobile/session", () => ({ deviceFieldsSchema: {}, sessionDto: mocks.sessionDto }));
vi.mock("@/lib/mobile/route", () => ({
  mobileRoute: (_id: string, handler: (request: Request, params: object, context: { baseUrl: string; auth: null }) => Promise<Response>) =>
    async (request: Request) => {
      try {
        return await handler(request, {}, { baseUrl: "https://events.example.test", auth: null });
      } catch {
        return new Response(null, { status: 500 });
      }
    },
}));

import { POST as exchange } from "@/app/api/mobile/v1/auth/google/route";

let n = 0;
let idToken = "";
const send = () => exchange(new Request("https://events.example.test/api/mobile/v1/auth/google", {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ idToken }),
}));

beforeEach(() => {
  vi.clearAllMocks();
  n += 1;
  idToken = `header.payload-${n}.signature`;
  mocks.evaluate.mockResolvedValue("allow");
  mocks.complete.mockResolvedValue({ id: "user_1", sessionVersion: 0 });
  mocks.issue.mockResolvedValue({ sessionId: "ms_1" });
  mocks.sessionDto.mockResolvedValue({ accessToken: "yma_x" });
});

describe("Google ID-token claim on POST /auth/google", () => {
  it("issues one session per token: the same token again is a 401 and issues nothing", async () => {
    expect((await send()).status).toBe(200);
    const again = await send();
    expect(again.status).toBe(401);
    expect(mocks.issue).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["linking refused", () => mocks.evaluate.mockResolvedValueOnce("deny"), 403],
    ["account creation off", () => mocks.evaluate.mockResolvedValueOnce("account_creation_disabled"), 403],
    ["the account write refused", () => mocks.complete.mockResolvedValueOnce(null), 403],
    ["no session issued", () => mocks.issue.mockResolvedValueOnce(null), 401],
    ["an error while linking", () => mocks.complete.mockRejectedValueOnce(new Error("database unavailable")), 500],
    ["an error while issuing the session", () => mocks.issue.mockRejectedValueOnce(new Error("database unavailable")), 500],
  ])("gives the token back when %s, so the same token works again once", async (_label, fail, status) => {
    fail();
    expect((await send()).status).toBe(status);
    expect((await send()).status).toBe(200);
    expect((await send()).status).toBe(401);
  });

  it("keeps the claim when a session was issued, even if the answer then fails", async () => {
    mocks.sessionDto.mockRejectedValueOnce(new Error("lost"));
    expect((await send()).status).toBe(500);
    expect((await send()).status).toBe(401);
    expect(mocks.issue).toHaveBeenCalledTimes(1);
  });
});
