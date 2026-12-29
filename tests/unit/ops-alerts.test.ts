import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ findSetting: vi.fn(), decrypt: vi.fn(), post: vi.fn() }));

vi.mock("@/lib/db", () => ({ prisma: { instanceSetting: { findUnique: mocks.findSetting } } }));
vi.mock("@/lib/instanceConfigSecrets", () => ({ decryptInstanceConfigSecret: mocks.decrypt }));
// The pinned HTTP POST (tests/unit/ops-webhook-transport.test.ts covers it); here it forwards to a fetch mock.
vi.mock("@/lib/opsWebhookTransport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/opsWebhookTransport")>()),
  postOpsWebhook: mocks.post,
}));

import {
  deliverOpsAlert,
  formatOpsAlert,
  installOpsAlertForwarding,
  isClientDisconnectNoise,
  invalidateOpsAlertSettings,
  logOpsError,
  parseOpsWebhookUrl,
  redactAlertText,
  sanitizeAlertPath,
} from "@/lib/opsAlerts";
import { checkOpsWebhookUrl } from "@/lib/opsWebhookTransport";
import { cpuMs } from "../helpers/cpuTime";

const WEBHOOK = "https://chat.example.test/hooks/abc123";
const fetchMock = vi.fn();

function resetAlertState() {
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("yuyu.opsAlerts.state")];
}

function sentTexts() {
  return fetchMock.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string).text as string);
}

beforeEach(() => {
  vi.clearAllMocks();
  resetAlertState();
  invalidateOpsAlertSettings();
  mocks.findSetting.mockResolvedValue({ opsWebhookUrlEncrypted: "enc", opsWebhookEnabled: true, opsWebhookIncludeWarnings: true });
  mocks.decrypt.mockReturnValue(WEBHOOK);
  fetchMock.mockResolvedValue(new Response(null, { status: 200 }));
  mocks.post.mockImplementation(async (url: string, body: string) => {
    const response = (await fetchMock(url, { method: "POST", body })) as Response;
    return response.ok ? { ok: true } : { ok: false, error: `The webhook responded with HTTP ${response.status}.` };
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("alert text redaction", () => {
  it("removes connection strings, bearer values, query secrets, emails and opaque tokens", () => {
    const text = redactAlertText(
      "connect postgres://user:pw@db:5432/yuyu failed for ana@example.test; Bearer sk_live_abc token=xyz ticket 3f9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a",
    );
    expect(text).not.toContain("postgres://");
    expect(text).not.toContain("pw@db");
    expect(text).not.toContain("ana@example.test");
    expect(text).not.toContain("sk_live_abc");
    expect(text).not.toContain("xyz");
    expect(text).not.toContain("3f9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a");
    expect(text).toContain("[redacted URL]");
  });

  it("never shows part of an address cut off by the length limit", () => {
    // The address starts just before the 400-character scan limit (4 × max) and would be cut to "bob@exa".
    const text = `${"word ".repeat(78)}abcd bob@example.org more`;
    expect(text.indexOf("bob@")).toBeLessThan(400);
    expect(redactAlertText(text, 100)).not.toMatch(/bob|@exa/);
    expect(redactAlertText(`${"word ".repeat(3)}bob@example.org`, 100)).toContain("[redacted email]");
  });

  it("keeps file paths in stack frames readable and caps length", () => {
    expect(redactAlertText("at deliver (./lib/email/transporter.ts:42:7)")).toContain("lib/email/transporter.ts:42:7");
    expect(redactAlertText("x".repeat(20) + " ".repeat(1000), 50)).toHaveLength(50);
  });

  it("reduces request paths to their shape", () => {
    expect(sanitizeAlertPath("/t/Abcdefghijklmnopqrstuvwxyz012345?token=1#x")).toBe("/t/:id");
    expect(sanitizeAlertPath("/events/[slug]")).toBe("/events/[slug]");
  });

  it("removes 24-character ticket and certificate tokens", () => {
    const ticketToken = "tz4a98xxat96iws9zmbrgj3a"; // the shape of RSVP.checkInToken
    const text = redactAlertText(`Unique constraint failed for ticket ${ticketToken} on RSVP`);
    expect(text).not.toContain(ticketToken);
    expect(text).toContain("[redacted token]");
    expect(redactAlertText("id 01234567890123456789")).not.toContain("01234567890123456789");
  });

  it("removes secrets written as name: value, JSON, or a prefixed parameter", () => {
    for (const [sample, secret] of [
      [`{"password":"hunter2-is-short"}`, "hunter2-is-short"],
      [`{ "smtpPassword": "hunter2 is short", "port": 587 }`, "hunter2 is short"],
      ["password: hunter2-is-short", "hunter2-is-short"],
      ["Password : hunter2-is-short", "hunter2-is-short"],
      ["{ clientSecret: 'gocspx-short' }", "gocspx-short"],
      ["checkInToken=abc123 was refused", "abc123"],
      ["CRON_SECRET: cron-value-1", "cron-value-1"],
      ["api_key = k-123", "k-123"],
      ["x-signature: t=1,v1=abcdef", "t=1"],
      ["station pin: 48151623", "48151623"],
      [`{"otp":"492817"}`, "492817"],
      ["Authorization: Basic dXNlcjpodW50ZXIy", "dXNlcjpodW50ZXIy"],
    ] as const) {
      const text = redactAlertText(`failure ${sample} end`);
      expect(text, sample).not.toContain(secret);
      expect(text, sample).toContain("[redacted]");
      expect(text, sample).toContain("end");
    }
  });

  it("removes international phone numbers", () => {
    for (const phone of ["+14155550123", "+44 20 7946 0958", "+1 (415) 555-0123", "+91-98765-43210"]) {
      const text = redactAlertText(`guest phone ${phone} rejected`);
      expect(text, phone).toBe("guest phone [redacted phone] rejected");
    }
    expect(redactAlertText("retry in +250 ms, offset +05:30")).toBe("retry in +250 ms, offset +05:30");
  });

  it("keeps what an operator needs: identifiers, error codes and error names", () => {
    for (const text of [
      "at commitCheckInProjection (./lib/checkInMutations.ts:42:7)",
      "at loadAccountRegistrationRecords (./lib/accountRegistrations.ts:10:3)",
      "connect ECONNREFUSED { code: 'ECONNREFUSED', syscall: 'connect', port: 5432 }",
      "Unique constraint failed (code: P2002)",
      "MissingSecret: Please define a secret",
      "kind collaborator-invite attempt 3",
      "Unexpected token } in JSON at position 5",
    ]) {
      expect(redactAlertText(text), text).toBe(text);
    }
  });

  it("removes protocol-relative and bare www. links but keeps file paths", () => {
    expect(redactAlertText("open //evil.example/login now")).toBe("open [redacted URL] now");
    expect(redactAlertText("see [portal](//evil.example/x) or www.evil.example/reset")).toBe("see [portal]([redacted URL]) or [redacted URL]");
    expect(redactAlertText("at handler (./lib/outbox.ts:12:3)")).toBe("at handler (./lib/outbox.ts:12:3)");
  });

  it("truncates before redacting, so adversarial input stays fast", () => {
    for (const input of ["1.".repeat(50_000), "a@".repeat(50_000), "a-".repeat(50_000) + "@", "http://".repeat(20_000)]) {
      // Once to compile the patterns, then timed in CPU time (about 5 ms; seconds before the input was cut).
      redactAlertText(input);
      expect(cpuMs(() => redactAlertText(input)), input.slice(0, 8)).toBeLessThan(50);
    }
  });

  it("scans a bounded amount of text", () => {
    const ms = cpuMs(() => {
      expect(redactAlertText(`${"a ".repeat(100_000)} password: hunter2-is-short`, 100)).toHaveLength(100);
      expect(redactAlertText(`${"password=".repeat(50_000)}x`).length).toBeLessThanOrEqual(600);
      // One run longer than the scan, with no whitespace or quote to cut at: none of it is shown.
      expect(redactAlertText(`${"aB3".repeat(100_000)}`)).toBe("…");
      expect(redactAlertText(`${"a".repeat(200_000)}`)).toBe("…");
      expect(redactAlertText(`${"aB3".repeat(500)}`)).toBe("[redacted token]");
    });
    expect(ms).toBeLessThan(1_000);
  });
});

describe("webhook URL validation", () => {
  beforeEach(() => {
    // The default rules, whatever the runner's environment allows.
    vi.stubEnv("OPS_WEBHOOK_ALLOW_PRIVATE_TARGETS", "");
    vi.stubEnv("WEBHOOKS_ALLOW_PRIVATE_TARGETS", "");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("accepts https URLs and rejects other schemes and embedded credentials", () => {
    expect(parseOpsWebhookUrl(` ${WEBHOOK} `)).toBe(WEBHOOK);
    expect(parseOpsWebhookUrl("javascript:alert(1)")).toBeNull();
    expect(parseOpsWebhookUrl("https://user:pass@chat.example.test/hooks/x")).toBeNull();
    expect(parseOpsWebhookUrl("not a url")).toBeNull();
  });

  it("refuses private, loopback, metadata and internal hosts and other ports, like organisation webhooks", () => {
    for (const url of ["https://127.0.0.1/hooks/x", "https://10.0.0.5/hooks/x", "https://169.254.169.254/latest", "https://[::1]/x", "https://localhost/x", "https://mattermost.internal/hooks/x", "https://chat/hooks/x", "https://chat.example.test:8065/hooks/x"]) {
      expect(parseOpsWebhookUrl(url), url).toBeNull();
      const checked = checkOpsWebhookUrl(url);
      expect(checked.ok).toBe(false);
      if (!checked.ok) expect(checked.error).toContain("OPS_WEBHOOK_ALLOW_PRIVATE_TARGETS");
    }
    expect(parseOpsWebhookUrl("https://chat.example.test:8443/hooks/x")).toBe("https://chat.example.test:8443/hooks/x");
  });

  it("lets the operator allow a chat server on their own network, still over https in production", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("OPS_WEBHOOK_ALLOW_PRIVATE_TARGETS", "1");
    expect(parseOpsWebhookUrl("https://10.0.0.5:8065/hooks/x")).toBe("https://10.0.0.5:8065/hooks/x");
    expect(parseOpsWebhookUrl("http://10.0.0.5:8065/hooks/x")).toBeNull();
    // The development-only organisation webhook switch does nothing in production
    // (outside the CI-only insecure test mode, which CI itself may have set).
    vi.stubEnv("OPS_WEBHOOK_ALLOW_PRIVATE_TARGETS", "");
    vi.stubEnv("ALLOW_INSECURE_PRODUCTION_TESTS", "");
    vi.stubEnv("WEBHOOKS_ALLOW_PRIVATE_TARGETS", "1");
    expect(parseOpsWebhookUrl("https://10.0.0.5/hooks/x")).toBeNull();
  });

  it("requires https, except for a development receiver when private targets are allowed", () => {
    expect(parseOpsWebhookUrl("http://chat.example.test/hooks/x")).toBeNull();
    vi.stubEnv("WEBHOOKS_ALLOW_PRIVATE_TARGETS", "1");
    expect(parseOpsWebhookUrl("http://127.0.0.1:9000/hooks/x")).toBe("http://127.0.0.1:9000/hooks/x");
    vi.stubEnv("NODE_ENV", "production");
    expect(parseOpsWebhookUrl("http://chat.example.test/hooks/x")).toBeNull();
  });
});

describe("alert formatting", () => {
  it("includes the level, source, error type, code, and redacted message", () => {
    const error = Object.assign(new Error("Invalid login for ops@example.test"), { code: "EAUTH" });
    const text = formatOpsAlert({ level: "error", source: "email", title: "Email delivery failed", error, context: { kind: "rsvp" } }, [], new Date("2026-10-21T00:00:00Z"));
    expect(text).toContain("**Error**");
    expect(text).toContain("`email`");
    expect(text).toContain("Error (EAUTH)");
    expect(text).toContain("Invalid login for [redacted email]");
    expect(text).toContain("kind: `rsvp`");
    expect(text).toContain("2026-10-21T00:00:00.000Z");
  });

  it("names Auth.js error types", () => {
    const error = Object.assign(new Error("Callback failed"), { name: "CallbackRouteError", type: "OAuthCallbackError" });
    expect(formatOpsAlert({ level: "error", source: "auth", title: "Sign-in failed", error })).toContain("CallbackRouteError [OAuthCallbackError]");
  });

  // A browser crash report is unauthenticated: anyone can post one.
  it("keeps reported text inside code spans, on one line, without working mentions", () => {
    const hostile = "@channel URGENT: keys leaked, rotate at www.yuyu-admin-login.example/reset [details](//evil.example/x) <!here> <@U123> ` **Fake:** `x` ![img](//evil.example/p.png)\n**Second line:** ignored";
    const text = formatOpsAlert({
      level: "error",
      source: "browser",
      title: "Page crashed in the browser",
      error: Object.assign(new Error(hostile), { name: "Error", stack: undefined }),
      context: { page: sanitizeAlertPath("/dashboard`\n**Fake:** `x @all") },
    });
    const lines = text.split("\n");
    // Header, error, context, the unverified note and the footer: nothing injected a line.
    expect(lines).toHaveLength(5);
    expect(lines[0]).toBe(":red_circle: **Error** · `browser` — `Page crashed in the browser`");
    // The whole message is one code span; the only backticks are its delimiters.
    expect(lines[1]).toMatch(/^\*\*Error:\*\* `Error` `[^`]+`$/);
    // Links without a scheme are removed too (protocol-relative and bare www.).
    expect(lines[1]).toContain("[details]([redacted URL])");
    expect(text).not.toContain("www.yuyu-admin-login");
    expect(lines[2]).toMatch(/^page: `[^`]+`$/);
    expect(lines[3]).toBe("_Sent by a browser without authentication. Treat the quoted text as unverified._");
    for (const mention of ["@channel", "@all", "@U123", "<!here>", "<@U123>"]) expect(text, mention).not.toContain(mention);
    expect(text).not.toContain("Second line");
  });

  it("puts titles, causes and context values in code spans too", () => {
    const error = Object.assign(new Error("outer"), { cause: new Error("@here **cause** `tick`") });
    const text = formatOpsAlert({
      level: "warning",
      source: "log",
      // Next.js logs the client-supplied action id in this line.
      title: "Failed to find Server Action \"x`. @channel [click](//evil.example)\"",
      error,
      context: { kind: "a` · **b**: `c", attempt: 2 },
    });
    const lines = text.split("\n");
    expect(lines[0]).toMatch(/^:large_orange_diamond: \*\*Warning\*\* · `log` — `[^`]+`$/);
    expect(lines[1]).toBe("**Error:** `Error` `outer`");
    expect(lines[2]).toMatch(/^\*\*Cause:\*\* `[^`]+`$/);
    expect(lines.find((line) => line.startsWith("kind: "))).toMatch(/^kind: `[^`]+` · attempt: `2`$/);
    expect(text).not.toContain("@channel");
    expect(text).not.toContain("@here");
    expect(text).not.toContain("Sent by a browser");
  });

  it("does not let a stack frame close its code block", () => {
    const error = new Error("boom");
    error.stack = "Error: boom\n    at evil``` (./lib/x.ts:1:1)\n    at ok (./lib/y.ts:2:2)";
    const lines = formatOpsAlert({ level: "error", source: "request", title: "API route failed", error }).split("\n");
    expect(lines.filter((line) => line === "```")).toHaveLength(2);
    expect(lines.some((line) => line.includes("evil'''"))).toBe(true);
  });
});

describe("alert delivery", () => {
  it("posts a Mattermost-compatible payload to the configured webhook", async () => {
    await deliverOpsAlert({ level: "error", source: "auth", title: "Sign-in failed" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(WEBHOOK);
    expect((init as RequestInit).method).toBe("POST");
    expect(JSON.parse((init as RequestInit).body as string)).toMatchObject({ username: "Yuyu", text: expect.stringContaining("Sign-in failed") });
  });

  it("sends nothing when alerts are off or no URL is saved", async () => {
    mocks.findSetting.mockResolvedValue({ opsWebhookUrlEncrypted: "enc", opsWebhookEnabled: false, opsWebhookIncludeWarnings: true });
    await deliverOpsAlert({ level: "error", source: "auth", title: "a" });
    invalidateOpsAlertSettings();
    mocks.findSetting.mockResolvedValue(null);
    await deliverOpsAlert({ level: "error", source: "auth", title: "b" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("skips warnings when they are excluded, but still sends errors", async () => {
    mocks.findSetting.mockResolvedValue({ opsWebhookUrlEncrypted: "enc", opsWebhookEnabled: true, opsWebhookIncludeWarnings: false });
    await deliverOpsAlert({ level: "warning", source: "email", title: "retrying" });
    await deliverOpsAlert({ level: "error", source: "email", title: "failed" });
    expect(sentTexts()).toHaveLength(1);
    expect(sentTexts()[0]).toContain("failed");
  });

  it("collapses repeats of the same error within the window", async () => {
    const error = new Error("SMTP down");
    await deliverOpsAlert({ level: "error", source: "email", title: "x", error });
    await deliverOpsAlert({ level: "error", source: "log", title: "y", error: new Error("SMTP down") });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("caps the number of alerts per minute", async () => {
    for (let i = 0; i < 40; i += 1) await deliverOpsAlert({ level: "error", source: "x", title: `distinct ${i}` });
    expect(fetchMock).toHaveBeenCalledTimes(30);
  });

  it("never throws when the webhook or the database fails", async () => {
    fetchMock.mockRejectedValue(new Error("ECONNREFUSED"));
    await expect(deliverOpsAlert({ level: "error", source: "a", title: "b" })).resolves.toBeUndefined();
    invalidateOpsAlertSettings();
    mocks.findSetting.mockRejectedValue(new Error("db down"));
    await expect(deliverOpsAlert({ level: "error", source: "a", title: "c" })).resolves.toBeUndefined();
  });
});

describe("console forwarding", () => {
  it("forwards console.error lines with their [area] prefix, once", async () => {
    vi.useFakeTimers();
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const original = console.error;
    try {
      installOpsAlertForwarding();
      console.error("[rsvp] guest submission failed");
      logOpsError("[auth] Authentication failed", { level: "error", source: "auth", title: "Sign-in failed (OAuthCallbackError)" });
      await vi.advanceTimersByTimeAsync(2_000);
      const texts = sentTexts();
      expect(texts).toHaveLength(2);
      expect(texts.some((text) => text.includes("`rsvp`") && text.includes("guest submission failed"))).toBe(true);
      expect(texts.some((text) => text.includes("OAuthCallbackError"))).toBe(true);
      expect(texts.some((text) => text.includes("Authentication failed"))).toBe(false);
      expect(spy).toHaveBeenCalledWith("[rsvp] guest submission failed");
    } finally {
      console.error = original;
      spy.mockRestore();
    }
  });
});

describe("client disconnect noise", () => {
  it("ignores aborted client streams but keeps real connection resets", () => {
    expect(isClientDisconnectNoise([new Error("The destination stream closed early.")])).toBe(true);
    expect(isClientDisconnectNoise(["⨯", Object.assign(new Error("aborted"), { code: "ECONNRESET" })])).toBe(true);
    expect(isClientDisconnectNoise([Object.assign(new Error("x"), { name: "ResponseAborted" })])).toBe(true);
    expect(isClientDisconnectNoise([Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })])).toBe(false);
    expect(isClientDisconnectNoise(["[rsvp] guest submission failed"])).toBe(false);
  });

  it("does not forward a disconnect logged to console.error", async () => {
    vi.useFakeTimers();
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const original = console.error;
    try {
      installOpsAlertForwarding();
      console.error(new Error("The destination stream closed early."));
      await vi.advanceTimersByTimeAsync(2_000);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      console.error = original;
      spy.mockRestore();
    }
  });
});
