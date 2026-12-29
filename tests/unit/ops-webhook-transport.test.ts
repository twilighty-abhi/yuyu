import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { alwaysRefusedOpsAddress, checkOpsWebhookUrl, OPS_WEBHOOK_REFUSED_ADDRESS_ERROR, postOpsWebhook } from "@/lib/opsWebhookTransport";
import { setWebhookResolverForTests } from "@/lib/webhooks/urlSafety";

/*
 * The operational alerts webhook POST (lib/opsWebhookTransport.ts): the
 * organisation-webhook target rules, the socket pinned to the vetted
 * address, no redirects, and answers that name only what an operator can
 * act on.
 */

type Received = { host: string | undefined; contentType: string | undefined; body: string };
const received: Received[] = [];
let status = 200;
let port = 0;
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    received.push({ host: req.headers.host, contentType: req.headers["content-type"], body });
    if (status === 302) res.setHeader("location", "http://127.0.0.1:1/elsewhere");
    res.statusCode = status;
    res.end("response body that is never read");
  });
});

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(() => server.close());

beforeEach(() => {
  // The default rules, whatever the runner's environment allows.
  vi.stubEnv("OPS_WEBHOOK_ALLOW_PRIVATE_TARGETS", "");
  vi.stubEnv("WEBHOOKS_ALLOW_PRIVATE_TARGETS", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
  setWebhookResolverForTests(null);
  received.length = 0;
  status = 200;
});

describe("postOpsWebhook", () => {
  it("refuses a private address before connecting, and says how an operator can allow it", async () => {
    const result = await postOpsWebhook(`https://127.0.0.1:${port}/hooks/x`, "{}");
    expect(result).toEqual({ ok: false, error: expect.stringContaining("OPS_WEBHOOK_ALLOW_PRIVATE_TARGETS") });
    expect(received).toHaveLength(0);
  });

  it("refuses a public-looking host name that resolves to a private address", async () => {
    setWebhookResolverForTests(async () => [{ address: "10.0.0.7", family: 4 }]);
    const result = await postOpsWebhook("https://alerts.example.test/hooks/x", "{}");
    expect(result).toEqual({ ok: false, error: expect.stringContaining("OPS_WEBHOOK_ALLOW_PRIVATE_TARGETS") });
  });

  it("with private targets allowed, posts JSON to the vetted address and reads nothing back", async () => {
    vi.stubEnv("OPS_WEBHOOK_ALLOW_PRIVATE_TARGETS", "1");
    // The name resolves only through the vetted lookup: the socket is pinned to it.
    setWebhookResolverForTests(async () => [{ address: "127.0.0.1", family: 4 }]);
    const result = await postOpsWebhook(`http://alerts.example.test:${port}/hooks/x`, JSON.stringify({ text: "hello" }));
    expect(result).toEqual({ ok: true });
    expect(received).toEqual([{ host: `alerts.example.test:${port}`, contentType: "application/json", body: '{"text":"hello"}' }]);
  });

  it("keeps link-local addresses, and loopback in production, refused even with private targets allowed", async () => {
    vi.stubEnv("OPS_WEBHOOK_ALLOW_PRIVATE_TARGETS", "1");
    for (const url of ["https://169.254.169.254/latest/meta-data", "https://[fe80::1]/hooks", "https://[::ffff:169.254.169.254]/x"]) {
      expect(checkOpsWebhookUrl(url), url).toEqual({ ok: false, error: OPS_WEBHOOK_REFUSED_ADDRESS_ERROR });
    }
    // A private address is what the switch is for.
    expect(checkOpsWebhookUrl("https://10.0.0.5:8065/hooks/x")).toEqual({ ok: true, url: "https://10.0.0.5:8065/hooks/x" });
    // A name that resolves to a link-local address is refused before connecting.
    setWebhookResolverForTests(async () => [{ address: "169.254.169.254", family: 4 }]);
    expect(await postOpsWebhook("https://metadata.example.test/x", "{}")).toEqual({ ok: false, error: OPS_WEBHOOK_REFUSED_ADDRESS_ERROR });
    setWebhookResolverForTests(async () => [{ address: "fe80::1", family: 6 }]);
    expect(await postOpsWebhook("https://link.example.test/x", "{}")).toEqual({ ok: false, error: OPS_WEBHOOK_REFUSED_ADDRESS_ERROR });
    expect(received).toHaveLength(0);
    // Production: loopback too, by literal and by name (resolved addresses go through
    // the same alwaysRefusedOpsAddress, covered below).
    vi.stubEnv("NODE_ENV", "production");
    for (const url of ["https://127.0.0.1/hooks", "https://[::1]/hooks", "https://localhost/hooks", "https://0.0.0.0/hooks"]) {
      expect(checkOpsWebhookUrl(url), url).toEqual({ ok: false, error: OPS_WEBHOOK_REFUSED_ADDRESS_ERROR });
    }
  });

  it("classifies the always-refused addresses", () => {
    for (const address of ["169.254.0.1", "169.254.169.254", "fe80::1", "febf::1", "[fe80::1%eth0]", "::ffff:169.254.1.1"]) expect(alwaysRefusedOpsAddress(address, false), address).toBe(true);
    for (const address of ["127.0.0.1", "::1", "10.0.0.1", "fd00::1", "192.168.1.1", "fec0::1"]) expect(alwaysRefusedOpsAddress(address, false), address).toBe(false);
    for (const address of ["127.0.0.1", "127.8.8.8", "::1", "::", "0.0.0.0", "::ffff:127.0.0.1"]) expect(alwaysRefusedOpsAddress(address, true), address).toBe(true);
    expect(alwaysRefusedOpsAddress("10.0.0.1", true)).toBe(false);
  });

  it("does not follow a redirect and reports the status", async () => {
    vi.stubEnv("OPS_WEBHOOK_ALLOW_PRIVATE_TARGETS", "1");
    status = 302;
    const result = await postOpsWebhook(`http://127.0.0.1:${port}/hooks/x`, "{}");
    expect(result).toEqual({ ok: false, error: "The webhook responded with HTTP 302." });
    expect(received).toHaveLength(1);
  });

  it("answers every network failure the same way", async () => {
    vi.stubEnv("OPS_WEBHOOK_ALLOW_PRIVATE_TARGETS", "1");
    const closed = http.createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const closedPort = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    expect(await postOpsWebhook(`http://127.0.0.1:${closedPort}/x`, "{}")).toEqual({ ok: false, error: "Could not reach the webhook." });
    setWebhookResolverForTests(async () => []);
    expect(await postOpsWebhook("http://nowhere.example.test/x", "{}")).toEqual({ ok: false, error: "Could not reach the webhook." });
  });
});
