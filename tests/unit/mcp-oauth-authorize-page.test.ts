import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

/*
 * The MCP OAuth consent page (`/oauth/authorize`) and request errors: the
 * page must never send a signed-out visitor to a redirect URI that any
 * dynamically registered client chose (RFC 9700 section 4.11.2), and a
 * client that has never completed a consent only gets a link the member
 * chooses to follow.
 */

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  check: vi.fn(),
  params: vi.fn(),
  organisations: vi.fn(),
  user: vi.fn(),
  recent: vi.fn(),
  redirect: vi.fn((to: string) => {
    throw new Error(`NEXT_REDIRECT ${to}`);
  }),
}));

vi.mock("server-only", () => ({}));
vi.mock("next/server", () => ({ connection: vi.fn(async () => undefined) }));
vi.mock("next/navigation", () => ({ redirect: mocks.redirect }));
vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/db", () => ({ prisma: { user: { findUniqueOrThrow: mocks.user } } }));
vi.mock("@/lib/publicUrl", () => ({ getRequestOrigin: vi.fn(async () => "https://yuyu.test") }));
vi.mock("@/lib/reauth", () => ({ hasRecentAuthentication: mocks.recent }));
vi.mock("@/components/chrome/SiteHeader", () => ({ YuyuWordmark: () => null }));
vi.mock("@/components/mcp/McpConsentForm", () => ({ McpConsentForm: () => "consent-form" }));
vi.mock("@/lib/mcp/oauth/metadata", () => ({ MCP_AUTHORIZE_PATH: "/oauth/authorize", mcpOAuthOrigin: (origin: string) => origin }));
vi.mock("@/lib/core/mcpOAuth", () => ({
  authorizationParamsFrom: mocks.params,
  checkAuthorizationRequest: mocks.check,
  loadConnectableOrganisations: mocks.organisations,
}));
vi.mock("@/lib/mcp/tools", () => ({ MCP_TOOL_GROUP_DEFINITIONS: {}, allowedMcpToolGroups: () => [] }));

import AuthorizePage from "@/app/oauth/authorize/page";
import { authorizationErrorDisposition } from "@/lib/mcp/oauth/redirectUris";

const PARAMS = { response_type: "token", client_id: "ymcc_client", redirect_uri: "https://attacker.example/cb" };
const ERROR_REDIRECT = "https://attacker.example/cb?error=unsupported_response_type&iss=https%3A%2F%2Fyuyu.test";

async function render() {
  const element = (await AuthorizePage({ searchParams: Promise.resolve(PARAMS) })) as ReactElement;
  return renderToStaticMarkup(element);
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.params.mockReturnValue(PARAMS);
});

describe("authorizationErrorDisposition", () => {
  it("never redirects a signed-out visitor, and redirects only for a client that completed a consent", () => {
    expect(authorizationErrorDisposition({ signedIn: false, clientHasConsented: false })).toBe("sign-in");
    expect(authorizationErrorDisposition({ signedIn: false, clientHasConsented: true })).toBe("sign-in");
    expect(authorizationErrorDisposition({ signedIn: true, clientHasConsented: false })).toBe("show");
    expect(authorizationErrorDisposition({ signedIn: true, clientHasConsented: true })).toBe("redirect");
  });
});

describe("/oauth/authorize request errors", () => {
  it("sends a signed-out visitor to sign in, never to the client's address", async () => {
    mocks.auth.mockResolvedValue(null);
    mocks.check.mockResolvedValue({ kind: "redirect", redirectTo: ERROR_REDIRECT, destination: "attacker.example", clientHasConsented: true });
    await expect(render()).rejects.toThrow(/NEXT_REDIRECT \/login\?callbackUrl=/);
    expect(mocks.redirect).toHaveBeenCalledTimes(1);
    expect(mocks.redirect.mock.calls[0]![0]).toMatch(/^\/login\?callbackUrl=%2Foauth%2Fauthorize%3F/);
  });

  it("shows the error with a manual link to a client that never completed a consent", async () => {
    mocks.auth.mockResolvedValue({ user: { id: "user_1" } });
    mocks.check.mockResolvedValue({ kind: "redirect", redirectTo: ERROR_REDIRECT, destination: "attacker.example", clientHasConsented: false });
    const html = await render();
    expect(mocks.redirect).not.toHaveBeenCalled();
    expect(html).toContain("Return to attacker.example");
    expect(html).toContain(`href="${ERROR_REDIRECT.replace(/&/g, "&amp;")}"`);
  });

  it("sends the error back to a client that has completed a consent, for a signed-in member", async () => {
    mocks.auth.mockResolvedValue({ user: { id: "user_1" } });
    mocks.check.mockResolvedValue({ kind: "redirect", redirectTo: ERROR_REDIRECT, destination: "attacker.example", clientHasConsented: true });
    await expect(render()).rejects.toThrow(`NEXT_REDIRECT ${ERROR_REDIRECT}`);
  });

  it("shows an unknown client or redirect URI on the page without asking anyone to sign in", async () => {
    mocks.auth.mockResolvedValue(null);
    mocks.check.mockResolvedValue({ kind: "invalid", message: "This assistant is not registered with Yuyu." });
    const html = await render();
    expect(html).toContain("This assistant is not registered with Yuyu.");
    expect(mocks.redirect).not.toHaveBeenCalled();
  });
});
