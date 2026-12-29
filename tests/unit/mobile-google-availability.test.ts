import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Mobile Google sign-in fails closed without GOOGLE_MOBILE_CLIENT_IDS: the
 * public config endpoint stops advertising Google and the exchange answers
 * 403 before looking at the token, even though web Google SSO is configured.
 */

const mocks = vi.hoisted(() => ({ google: vi.fn(), registration: vi.fn(), issue: vi.fn(), sessionDto: vi.fn(), accountFind: vi.fn(), userFind: vi.fn(), limit: vi.fn() }));

vi.mock("@/lib/db", () => ({ prisma: { user: { findUnique: mocks.userFind }, account: { findUnique: mocks.accountFind } } }));
vi.mock("@/lib/opsAlerts", () => ({ logOpsError: vi.fn() }));
vi.mock("@/lib/rateLimit", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/rateLimit")>()), checkRateLimitById: mocks.limit }));
vi.mock("@/lib/instanceSettings", () => ({ getGoogleSsoSettings: mocks.google, isNewUserRegistrationEnabled: mocks.registration }));
vi.mock("@/lib/mobileAuth", () => ({ issueMobileSession: mocks.issue }));
vi.mock("@/lib/mobile/session", () => ({ deviceFieldsSchema: {}, sessionDto: mocks.sessionDto }));
// Only the handler is under test; monitoring, auth and the base URL lookup are route plumbing.
vi.mock("@/lib/mobile/route", () => ({
  mobileRoute: (_id: string, handler: (request: Request, params: object, context: { baseUrl: string; auth: null }) => Promise<Response>) =>
    (request: Request) => handler(request, {}, { baseUrl: "https://events.example.test", auth: null }),
}));

import { GET as getConfig } from "@/app/api/mobile/v1/auth/config/route";
import { POST as exchange } from "@/app/api/mobile/v1/auth/google/route";

const WEB = "web-client.apps.googleusercontent.com";
const ANDROID = "android-client.apps.googleusercontent.com";
const before = process.env.GOOGLE_MOBILE_CLIENT_IDS;

const configRequest = () => getConfig(new Request("https://events.example.test/api/mobile/v1/auth/config"));
const exchangeRequest = (idToken: string) => exchange(new Request("https://events.example.test/api/mobile/v1/auth/google", {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ idToken }),
}));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.google.mockResolvedValue({ clientId: WEB, clientSecret: "secret" });
  mocks.registration.mockResolvedValue(true);
  mocks.limit.mockResolvedValue(true);
});

afterEach(() => {
  if (before === undefined) delete process.env.GOOGLE_MOBILE_CLIENT_IDS;
  else process.env.GOOGLE_MOBILE_CLIENT_IDS = before;
});

describe("mobile Google sign-in without GOOGLE_MOBILE_CLIENT_IDS", () => {
  it("is not advertised by GET /auth/config, and the web client id is withheld", async () => {
    delete process.env.GOOGLE_MOBILE_CLIENT_IDS;
    const response = await configRequest();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      data: { instanceName: "Yuyu", googleSignIn: { enabled: false, webClientId: null }, signupEnabled: true, baseUrl: "https://events.example.test" },
    });
  });

  it("refuses POST /auth/google with 403 before the token is examined", async () => {
    process.env.GOOGLE_MOBILE_CLIENT_IDS = "";
    const response = await exchangeRequest("header.payload.signature");
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ ok: false, error: { code: "FORBIDDEN", message: "Google sign-in is not available on this Yuyu instance." } });
    expect(mocks.userFind).not.toHaveBeenCalled();
    expect(mocks.accountFind).not.toHaveBeenCalled();
    expect(mocks.issue).not.toHaveBeenCalled();
  });
});

describe("mobile Google sign-in rate limit", () => {
  it("applies the per-address sign-in bucket before looking at the token", async () => {
    process.env.GOOGLE_MOBILE_CLIENT_IDS = ANDROID;
    mocks.limit.mockResolvedValueOnce(false);
    const response = await exchangeRequest("header.payload.signature");
    expect(response.status).toBe(429);
    expect((await response.json()).error.code).toBe("RATE_LIMITED");
    expect(mocks.limit).toHaveBeenCalledWith("auth", expect.stringMatching(/^ip:/));
    expect(mocks.google).not.toHaveBeenCalled();
  });
});

describe("mobile Google sign-in with GOOGLE_MOBILE_CLIENT_IDS", () => {
  it("is advertised with the web client id, and a bad token is a 401", async () => {
    process.env.GOOGLE_MOBILE_CLIENT_IDS = ANDROID;
    expect((await (await configRequest()).json()).data.googleSignIn).toEqual({ enabled: true, webClientId: WEB });

    // Not a JWT, so verification fails without contacting Google.
    const response = await exchangeRequest("not-a-jwt");
    expect(response.status).toBe(401);
    expect((await response.json()).error.code).toBe("UNAUTHENTICATED");
    expect(mocks.issue).not.toHaveBeenCalled();
  });
});
