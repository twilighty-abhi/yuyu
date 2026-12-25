import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * POST /api/email-events/:provider (docs/EMAIL_BOUNCES.md, "Provider
 * webhooks"): unknown and turned-off providers are a plain 404 before
 * anything else; a request that fails the provider's check is one generic
 * 401 and records nothing; a verified one is recorded as a provider-webhook
 * report; a database failure answers 500 so the provider retries; nothing
 * about a request is logged. The parsers and checks are in
 * email-provider-events.test.ts, the recording in
 * tests/integration/email-provider-events.db.test.ts.
 */

const mocks = vi.hoisted(() => ({ load: vi.fn(), record: vi.fn(), claim: vi.fn() }));

vi.mock("@/lib/email/providerWebhookSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/email/providerWebhookSettings")>()),
  loadProviderWebhook: mocks.load,
}));
vi.mock("@/lib/core/emailProviderEvents", () => ({ recordReportedFeedback: mocks.record, claimProviderToken: mocks.claim }));

import crypto from "node:crypto";
import { POST } from "@/app/api/email-events/[provider]/route";

const SECRET = "a-long-random-webhook-secret-0123456789";
const ADDRESS = "meera@example.test";
const BODY = JSON.stringify({ RecordType: "Bounce", Type: "HardBounce", Email: ADDRESS, Metadata: { "yuyu-ref-a": "cmsg1..." } });

function call(provider: string, init: { body?: string; authorization?: string; headers?: Record<string, string> } = {}) {
  const request = new Request(`https://events.example.test/api/email-events/${provider}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(init.authorization ? { authorization: init.authorization } : {}), ...init.headers },
    body: init.body ?? BODY,
  });
  return POST(request, { params: Promise.resolve({ provider }) } as never);
}

const basic = (password: string) => `Basic ${Buffer.from(`postmark:${password}`).toString("base64")}`;

beforeAll(() => vi.stubEnv("MFA_ENCRYPTION_KEY", Buffer.alloc(32, 5).toString("base64")));
afterAll(() => vi.unstubAllEnvs());

beforeEach(() => {
  vi.resetAllMocks();
  mocks.load.mockImplementation(async (provider: string) => (provider === "POSTMARK" ? { provider: "POSTMARK", secret: SECRET } : null));
  mocks.record.mockResolvedValue({ recorded: 1, duplicate: 0, ignored: 0 });
  mocks.claim.mockResolvedValue(true);
});

describe("POST /api/email-events/:provider", () => {
  it("answers 404 for an unknown provider without reading settings", async () => {
    for (const provider of ["unknown", "Postmark", "POSTMARK", "ses.json", "..", "constructor", "__proto__"]) {
      const response = await call(provider, { authorization: basic(SECRET) });
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "Not found." });
    }
    expect(mocks.load).not.toHaveBeenCalled();
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it("answers the same 404 for a known provider that is not turned on", async () => {
    const response = await call("sendgrid");
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Not found." });
    expect(mocks.load).toHaveBeenCalledWith("SENDGRID");
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it("refuses a request without the right credentials and records nothing", async () => {
    for (const authorization of [undefined, basic("wrong-secret-wrong-secret-0000"), `Bearer ${SECRET}`]) {
      const response = await call("postmark", { authorization });
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "Unauthorized." });
    }
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it("records a verified request's reports as provider-webhook reports", async () => {
    const response = await call("postmark", { authorization: basic(SECRET) });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ ok: true });
    expect(mocks.record).toHaveBeenCalledWith([{ kind: "hard", recipient: ADDRESS, reference: "cmsg1..." }], "PROVIDER_WEBHOOK");
  });

  it("answers 200 for a verified request with nothing to record", async () => {
    const response = await call("postmark", { authorization: basic(SECRET), body: JSON.stringify({ RecordType: "Delivery", Email: ADDRESS }) });
    expect(response.status).toBe(200);
    expect(mocks.record).toHaveBeenCalledWith([], "PROVIDER_WEBHOOK");
  });

  it("answers 400 for a verified body that is not JSON and 413 for one too large", async () => {
    expect((await call("postmark", { authorization: basic(SECRET), body: "{" })).status).toBe(400);
    expect((await call("postmark", { authorization: basic(SECRET), body: "x".repeat(2 * 1024 * 1024 + 1) })).status).toBe(413);
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it("answers 500 without details when recording fails, and logs nothing about the request", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.record.mockRejectedValue(new Error(`database down while recording ${ADDRESS}`));
    const response = await call("postmark", { authorization: basic(SECRET) });
    expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toContain(ADDRESS);
    const logged = JSON.stringify(error.mock.calls);
    expect(logged).not.toContain(ADDRESS);
    expect(logged).not.toContain(SECRET);
    error.mockRestore();
  });

  it("answers 503 when the settings cannot be read or email keys are missing", async () => {
    mocks.load.mockRejectedValueOnce(new Error("db down"));
    expect((await call("postmark", { authorization: basic(SECRET) })).status).toBe(503);
    vi.stubEnv("MFA_ENCRYPTION_KEY", "");
    try {
      expect((await call("postmark", { authorization: basic(SECRET) })).status).toBe(503);
    } finally {
      vi.stubEnv("MFA_ENCRYPTION_KEY", Buffer.alloc(32, 5).toString("base64"));
    }
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it("claims a Mailgun token once per event: a reused signature with another event is 401, a failing store 503", async () => {
    const key = "mailgun-signing-key-0123456789";
    mocks.load.mockImplementation(async (provider: string) => (provider === "MAILGUN" ? { provider: "MAILGUN", secret: key } : null));
    const timestamp = String(Math.floor(Date.now() / 1000));
    const token = "0123456789abcdef0123456789abcdef0123456789abcdef00";
    const body = JSON.stringify({ signature: { timestamp, token, signature: crypto.createHmac("sha256", key).update(timestamp + token).digest("hex") }, "event-data": { event: "complained", recipient: ADDRESS } });

    expect((await call("mailgun", { body })).status).toBe(200);
    expect(mocks.claim).toHaveBeenCalledWith(expect.objectContaining({ provider: "MAILGUN", token, payloadDigest: expect.stringMatching(/^[0-9a-f]{64}$/) }));
    expect(mocks.record).toHaveBeenCalledTimes(1);

    mocks.claim.mockResolvedValueOnce(false);
    expect((await call("mailgun", { body })).status).toBe(401);
    mocks.claim.mockRejectedValueOnce(new Error("db down"));
    expect((await call("mailgun", { body })).status).toBe(503);
    expect(mocks.record).toHaveBeenCalledTimes(1);
  });
});
