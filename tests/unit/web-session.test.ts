import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ create: vi.fn(), findFirst: vi.fn(), deleteMany: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: { session: { create: db.create, findFirst: db.findFirst, deleteMany: db.deleteMany } } }));

import {
  endWebSession,
  isWebSessionLive,
  startWebSession,
  WEB_SESSION_ABSOLUTE_SECONDS,
  WEB_SESSION_IDLE_SECONDS,
  webSessionCookie,
} from "@/lib/webSession";

const DAY = 24 * 60 * 60;
const digestOf = (sessionId: string) => createHash("sha256").update(`web-session:${sessionId}`).digest("hex");

beforeEach(() => {
  vi.clearAllMocks();
  db.findFirst.mockResolvedValue({ id: "row_1" });
});

describe("recorded web sign-ins", () => {
  it("keeps the idle and the fixed lifetime as deliberate values", () => {
    expect(WEB_SESSION_IDLE_SECONDS).toBe(14 * DAY);
    expect(WEB_SESSION_ABSOLUTE_SECONDS).toBe(30 * DAY);
    expect(WEB_SESSION_IDLE_SECONDS).toBeLessThan(WEB_SESSION_ABSOLUTE_SECONDS);
  });

  it("stores only a digest of a random id, with the fixed end of the sign-in", async () => {
    const now = Date.UTC(2026, 11, 9);
    const first = await startWebSession("user_1", now);
    const second = await startWebSession("user_1", now);
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(second).not.toBe(first);
    expect(db.create).toHaveBeenNthCalledWith(1, {
      data: { sessionToken: digestOf(first), userId: "user_1", expires: new Date(now + 30 * DAY * 1000) },
    });
    expect(JSON.stringify(db.create.mock.calls)).not.toContain(first);
  });

  it("asks for the sign-in of that user, before its end, at the JWT's session version, in one query", async () => {
    const now = Date.UTC(2026, 11, 9);
    expect(await isWebSessionLive("session_1", "user_1", 4, now)).toBe(true);
    expect(db.findFirst).toHaveBeenCalledExactlyOnceWith({
      where: { sessionToken: digestOf("session_1"), userId: "user_1", expires: { gt: new Date(now) }, user: { sessionVersion: 4 } },
      select: { id: true },
    });
    db.findFirst.mockResolvedValue(null);
    expect(await isWebSessionLive("session_1", "user_1", 4, now)).toBe(false);
  });

  it.each([
    [undefined, 4],
    ["", 4],
    [42, 4],
    ["session_1", undefined],
    ["session_1", "4"],
  ])("refuses a JWT without a usable sign-in id or session version (%j, %j) without a query", async (sessionId, sessionVersion) => {
    expect(await isWebSessionLive(sessionId, "user_1", sessionVersion)).toBe(false);
    expect(db.findFirst).not.toHaveBeenCalled();
  });

  it("ends exactly one sign-in on sign-out and ignores a token without an id", async () => {
    await endWebSession("session_1");
    expect(db.deleteMany).toHaveBeenCalledExactlyOnceWith({ where: { sessionToken: digestOf("session_1") } });
    await endWebSession(undefined);
    await endWebSession("");
    expect(db.deleteMany).toHaveBeenCalledOnce();
  });
});

describe("session cookie name", () => {
  it("uses the __Host- prefix with Secure exactly when the deployment URL is HTTPS", () => {
    expect(webSessionCookie("https://events.example.test")).toEqual({
      name: "__Host-yuyu.session-token.v2",
      options: { httpOnly: true, sameSite: "lax", path: "/", secure: true },
    });
    expect(webSessionCookie(" HTTPS://events.example.test ").name).toBe("__Host-yuyu.session-token.v2");
    // A prefixed cookie without Secure is dropped by browsers, so plain HTTP keeps the old name.
    for (const url of ["http://localhost:3000", "http://127.0.0.1:3000", ""]) {
      expect(webSessionCookie(url)).toEqual({ name: "yuyu.session-token.v2" });
    }
  });

  it("reads AUTH_URL, then NEXTAUTH_URL", () => {
    vi.stubEnv("AUTH_URL", "https://events.example.test");
    expect(webSessionCookie().name).toBe("__Host-yuyu.session-token.v2");
    vi.stubEnv("AUTH_URL", "http://localhost:3000");
    vi.stubEnv("NEXTAUTH_URL", "https://events.example.test");
    expect(webSessionCookie().name).toBe("yuyu.session-token.v2");
    vi.unstubAllEnvs();
  });
});
