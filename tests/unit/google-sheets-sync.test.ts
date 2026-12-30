import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Google Sheets sync (docs/INTEGRATIONS.md, "Google Sheets"): the adapter's
 * planning and its calls against an in-memory Google, error classification,
 * OAuth URL and token handling, and the sealed OAuth state.
 */

process.env.MFA_ENCRYPTION_KEY ||= Buffer.alloc(32, 5).toString("base64");

import { IntegrationProviderError, type IntegrationColumn } from "@/lib/integrations/adapter";
import {
  chunkRowRequests,
  googleSheetsAdapter,
  GOOGLE_SHEETS_QUOTA,
  KEY_COLUMN_HEADER,
  planDeletes,
  planUpserts,
  sheetRow,
  SHEETS_ROWS_PER_REQUEST,
  spreadsheetUrl,
} from "@/lib/integrations/google/sheets";
import { GOOGLE_DRIVE_FILE_SCOPE, googleFetch, retryAfterMs, sheetsApiError } from "@/lib/integrations/google/http";
import { createPkcePair, exchangeGoogleCode, GoogleConnectError, googleAccountLabel, googleAuthorizeUrl, googleNeedsRefresh, refreshGoogleCredentials, revokeGoogleGrant } from "@/lib/integrations/google/oauth";
import { isStateFresh, newOAuthState, openOAuthState, sealOAuthState, stateMatches, type GoogleSheetsOAuthState } from "@/lib/integrations/google/state";
import { googleConnectNotice } from "@/lib/integrations/google/connectResults";
import { createFakeGoogleSheets, type FakeGoogleSheets } from "../helpers/fakeGoogleSheets";

const columns: IntegrationColumn[] = [
  { key: "name", header: "Name" },
  { key: "email", header: "Email" },
];
const config = { clientId: "fake-client.apps.googleusercontent.test", clientSecret: "fake-client-secret", redirectUri: "https://events.example.test/api/integrations/google-sheets/callback" };

function response(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers });
}

describe("planning sheet writes", () => {
  it("writes values literally, clears empty cells and puts the row key first", () => {
    const row = sheetRow("isr_1", columns, { name: "=HYPERLINK(\"https://example.test\")", email: "" });
    expect(row.values).toEqual([{ userEnteredValue: { stringValue: "isr_1" } }, { userEnteredValue: { stringValue: "=HYPERLINK(\"https://example.test\")" } }, {}]);
    expect(JSON.stringify(row)).not.toContain("formulaValue");
  });

  it("updates rows found by key and appends the rest, wherever the rows were moved", () => {
    const keys = ["isr_b", "", "isr_a", "isr_a"];
    const items = planUpserts(keys, [
      { rowKey: "isr_a", externalId: "isr_a", values: { name: "A" } },
      { rowKey: "isr_new", externalId: null, values: { name: "N" } },
      { rowKey: "isr_b", externalId: null, values: { name: "B" } },
    ], columns);
    expect(items.map((item) => Object.keys(item.request)[0])).toEqual(["updateCells", "updateCells", "appendCells"]);
    // The first row holding a key wins; grid row = index + 1 (row 0 is the header).
    expect((items[0]!.request.updateCells as { start: { rowIndex: number } }).start.rowIndex).toBe(3);
    expect((items[1]!.request.updateCells as { start: { rowIndex: number } }).start.rowIndex).toBe(1);
  });

  it("deletes every row holding a key, bottom-up and merged into ranges", () => {
    const requests = planDeletes(["isr_1", "isr_2", "isr_3", "isr_keep", "isr_1"], 100, new Set(["isr_1", "isr_2", "isr_3"]));
    expect(requests).toEqual([
      { deleteDimension: { range: { sheetId: 0, dimension: "ROWS", startIndex: 5, endIndex: 6 } } },
      { deleteDimension: { range: { sheetId: 0, dimension: "ROWS", startIndex: 1, endIndex: 4 } } },
    ]);
    expect(planDeletes(["isr_1"], 100, new Set(["missing"]))).toEqual([]);
  });

  it("keeps one blank row when every row below the header goes", () => {
    const requests = planDeletes(["isr_1", "isr_2"], 3, new Set(["isr_1", "isr_2"]));
    expect(requests[0]).toEqual({ appendDimension: { sheetId: 0, dimension: "ROWS", length: 1 } });
  });

  it("splits writes by row count and request size", () => {
    const small = Array.from({ length: SHEETS_ROWS_PER_REQUEST * 2 + 1 }, () => ({ request: { appendCells: { rows: [] } }, rows: 1 }));
    expect(chunkRowRequests(small).map((chunk) => chunk.length)).toEqual([SHEETS_ROWS_PER_REQUEST, SHEETS_ROWS_PER_REQUEST, 1]);
    const big = Array.from({ length: 3 }, () => ({ request: { appendCells: { value: "x".repeat(900_000) } }, rows: 1 }));
    expect(chunkRowRequests(big).map((chunk) => chunk.length)).toEqual([2, 1]);
  });

  it("stays inside Google's per-account and per-project minute limits", () => {
    expect(GOOGLE_SHEETS_QUOTA.perConnection).toBeLessThan(60);
    expect(GOOGLE_SHEETS_QUOTA.perInstance).toBeLessThan(300);
  });

  it("builds the spreadsheet link itself", () => {
    expect(spreadsheetUrl("abcDEF_123-xyz")).toBe("https://docs.google.com/spreadsheets/d/abcDEF_123-xyz/edit");
  });
});

describe("Google error classification", () => {
  it("maps statuses to the framework's kinds without Google's text", async () => {
    const cases: Array<[Response, string]> = [
      // A rejected access token is renewed first; only a refused refresh asks to reconnect.
      [response(401, { error: { status: "UNAUTHENTICATED", message: "secret detail" } }), "token_rejected"],
      [response(429, { error: { status: "RESOURCE_EXHAUSTED" } }, { "Retry-After": "30" }), "rate_limited"],
      [response(403, { error: { errors: [{ reason: "userRateLimitExceeded" }] } }), "rate_limited"],
      [response(403, { error: { status: "PERMISSION_DENIED", details: [{ reason: "SERVICE_DISABLED" }] } }), "transient"],
      [response(403, { error: { status: "PERMISSION_DENIED", details: [{ reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }] } }), "auth"],
      [response(403, { error: { status: "PERMISSION_DENIED", message: "The caller does not have permission" } }), "target_missing"],
      [response(404, { error: { status: "NOT_FOUND" } }), "target_missing"],
      [response(400, { error: { message: "No grid with id: 0" } }), "target_missing"],
      [response(400, { error: { message: "Invalid value at 'requests[0]'" } }), "transient"],
      [response(503, "<html>"), "transient"],
    ];
    for (const [res, kind] of cases) {
      const error = await sheetsApiError(res);
      expect(error.kind).toBe(kind);
      expect(error.message).not.toContain("secret detail");
    }
    expect((await sheetsApiError(response(429, {}, { "Retry-After": "30" }))).retryAfterMs).toBe(30_000);
  });

  it("never reports a refused new spreadsheet as a deleted one", async () => {
    const refused = await sheetsApiError(response(403, { error: { status: "PERMISSION_DENIED", message: "The user's Drive storage quota has been exceeded." } }), { creating: true });
    expect(refused.kind).toBe("transient");
    expect(refused.message).toMatch(/refused to create a spreadsheet/);
    expect((await sheetsApiError(response(404, { error: { status: "NOT_FOUND" } }), { creating: true })).kind).toBe("transient");
    // Rate limits, a disabled API and a missing scope keep their meaning.
    expect((await sheetsApiError(response(403, { error: { errors: [{ reason: "rateLimitExceeded" }] } }), { creating: true })).kind).toBe("rate_limited");
    expect((await sheetsApiError(response(403, { error: { details: [{ reason: "SERVICE_DISABLED" }] } }), { creating: true })).message).toMatch(/not enabled/);
    expect((await sheetsApiError(response(403, { error: { details: [{ reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }] } }), { creating: true })).kind).toBe("auth");
  });

  it("reads Retry-After as seconds or a date", () => {
    expect(retryAfterMs(new Response(null, { headers: { "Retry-After": "12" } }))).toBe(12_000);
    expect(retryAfterMs(new Response(null, { headers: { "Retry-After": new Date(70_000).toUTCString() } }), 10_000)).toBe(60_000);
    expect(retryAfterMs(new Response(null))).toBeUndefined();
  });
});

describe("requests to Google", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("refuses any host but Google's fixed API hosts, and never follows redirects", async () => {
    const fetchMock = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetchMock);
    const signal = AbortSignal.timeout(1000);
    for (const url of ["https://example.test/token", "http://sheets.googleapis.com/v4/spreadsheets", "https://sheets.googleapis.com.evil.test/", "https://user:pw@sheets.googleapis.com/"]) {
      await expect(googleFetch(url, { method: "GET", signal })).rejects.toThrow(/fixed API hosts/);
    }
    expect(fetchMock).not.toHaveBeenCalled();
    await googleFetch("https://sheets.googleapis.com/v4/spreadsheets", { method: "GET", signal });
    expect(fetchMock).toHaveBeenCalledWith("https://sheets.googleapis.com/v4/spreadsheets", expect.objectContaining({ redirect: "error", cache: "no-store" }));
  });

  it("turns a network failure into a retry with a fixed message, and passes aborts through", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("getaddrinfo ENOTFOUND with detail"); }));
    const error = await googleFetch("https://sheets.googleapis.com/v4/spreadsheets", { method: "GET", signal: AbortSignal.timeout(1000) }).catch((caught) => caught);
    expect(error).toBeInstanceOf(IntegrationProviderError);
    expect(error.message).not.toContain("ENOTFOUND");
    vi.stubGlobal("fetch", vi.fn(async () => { throw Object.assign(new Error("aborted"), { name: "AbortError" }); }));
    await expect(googleFetch("https://sheets.googleapis.com/v4/spreadsheets", { method: "GET", signal: AbortSignal.timeout(1000) })).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("Google OAuth", () => {
  let google: FakeGoogleSheets;
  beforeEach(() => {
    google = createFakeGoogleSheets(config);
    vi.stubGlobal("fetch", google.fetch);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("asks for drive.file only, offline, with PKCE and without merging other grants", () => {
    const pkce = createPkcePair();
    const url = new URL(googleAuthorizeUrl(config, "state-value", pkce.challenge));
    expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(url.searchParams.get("scope")).toBe(GOOGLE_DRIVE_FILE_SCOPE);
    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("redirect_uri")).toBe(config.redirectUri);
    expect(url.searchParams.has("include_granted_scopes")).toBe(false);
    expect(url.searchParams.has("client_secret")).toBe(false);
    expect(pkce.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("exchanges a code with the verifier and refuses a grant without drive.file or a refresh token", async () => {
    const pkce = createPkcePair();
    const ok = await exchangeGoogleCode(config, google.grantCode("organiser@example.test", pkce.challenge), pkce.verifier, AbortSignal.timeout(1000));
    expect(ok.scopes).toEqual([GOOGLE_DRIVE_FILE_SCOPE]);
    expect(ok.credentials.refreshToken).toBeTruthy();
    expect(Date.parse(ok.credentials.expiresAt!)).toBeGreaterThan(Date.now());

    await expect(exchangeGoogleCode(config, google.grantCode("organiser@example.test", pkce.challenge), "wrong-verifier-wrong-verifier-wrong-verifier", AbortSignal.timeout(1000))).rejects.toMatchObject({ reason: "exchange_failed" });
    await expect(exchangeGoogleCode(config, google.grantCode("organiser@example.test", pkce.challenge, { scope: "openid" }), pkce.verifier, AbortSignal.timeout(1000))).rejects.toMatchObject({ reason: "scope_missing" });
    await expect(exchangeGoogleCode(config, google.grantCode("organiser@example.test", pkce.challenge, { refresh: false }), pkce.verifier, AbortSignal.timeout(1000))).rejects.toBeInstanceOf(GoogleConnectError);
    // The client secret travels in the body, never in a URL.
    expect(google.requests.every((request) => !request.url.includes(config.clientSecret))).toBe(true);
  });

  it("refreshes before expiry, keeps the refresh token, and asks to reconnect when the grant is gone", async () => {
    const credentials = google.connect("organiser@example.test");
    const now = new Date();
    expect(googleNeedsRefresh(credentials, now)).toBe(false);
    expect(googleNeedsRefresh({ ...credentials, expiresAt: new Date(now.getTime() + 60_000).toISOString() }, now)).toBe(true);
    expect(googleNeedsRefresh({ accessToken: "x" }, now)).toBe(false);
    const refreshed = await refreshGoogleCredentials(config, credentials, AbortSignal.timeout(1000));
    expect(refreshed.accessToken).not.toBe(credentials.accessToken);
    expect(refreshed.refreshToken).toBe(credentials.refreshToken);
    await expect(refreshGoogleCredentials(config, { ...credentials, refreshToken: "1//unknown" }, AbortSignal.timeout(1000))).rejects.toMatchObject({ kind: "auth" });
    // The instance's client refused: not the organisation's grant, so no reconnect.
    await expect(refreshGoogleCredentials({ ...config, clientSecret: "wrong" }, credentials, AbortSignal.timeout(1000))).rejects.toMatchObject({ kind: "transient" });
  });

  it("revokes the grant, treats an unknown token as revoked, and labels the account best effort", async () => {
    const credentials = google.connect("organiser@example.test");
    expect(await googleAccountLabel(credentials.accessToken, AbortSignal.timeout(1000))).toBe("organiser@example.test");
    await revokeGoogleGrant(credentials, AbortSignal.timeout(1000));
    expect(google.revoked).toEqual([credentials.refreshToken]);
    await revokeGoogleGrant(credentials, AbortSignal.timeout(1000));
    expect(await googleAccountLabel(credentials.accessToken, AbortSignal.timeout(1000))).toBe("Google account");
    google.failNext(() => true, 500, {});
    await expect(revokeGoogleGrant(google.connect("other@example.test"), AbortSignal.timeout(1000))).rejects.toBeInstanceOf(IntegrationProviderError);
  });
});

describe("Google Sheets adapter against an in-memory Google", () => {
  let google: FakeGoogleSheets;
  beforeEach(() => {
    google = createFakeGoogleSheets(config);
    vi.stubGlobal("fetch", google.fetch);
  });
  afterEach(() => vi.unstubAllGlobals());

  const context = (credentials: { accessToken: string }) => ({ credentials, signal: AbortSignal.timeout(5000) });

  it("creates a spreadsheet, writes a frozen bold header with a hidden key column, then upserts and deletes rows", async () => {
    const credentials = google.connect("organiser@example.test");
    const target = await googleSheetsAdapter.ensureTarget({ ...context(credentials), targetId: null, title: "Fictional Meetup registrations", columns });
    expect(target.targetUrl).toBe(spreadsheetUrl(target.targetId));
    expect(target.targetLabel).toBe("Fictional Meetup registrations");
    const prepared = await googleSheetsAdapter.prepareTarget({ ...context(credentials), targetId: target.targetId, columns, reset: false });
    expect(prepared.externalIdsValid).toBe(true);
    const sheet = google.sheet(target.targetId)!;
    expect(google.header(target.targetId)).toEqual([KEY_COLUMN_HEADER, "Name", "Email"]);
    expect(sheet.frozenRowCount).toBe(1);
    expect(sheet.hiddenColumns.has(0)).toBe(true);
    expect(sheet.boldRows.has(0)).toBe(true);

    const written = await googleSheetsAdapter.upsertRows({
      ...context(credentials),
      targetId: target.targetId,
      columns,
      rows: [
        { rowKey: "isr_a", externalId: null, values: { name: "Ada", email: "ada@example.test" } },
        { rowKey: "isr_b", externalId: null, values: { name: "=1+1", email: "grace@example.test" } },
      ],
    });
    expect(written).toEqual([{ rowKey: "isr_a", externalId: "isr_a" }, { rowKey: "isr_b", externalId: "isr_b" }]);
    expect(google.rows(target.targetId)).toEqual([["isr_a", "Ada", "ada@example.test"], ["isr_b", "=1+1", "grace@example.test"]]);

    // Someone sorts the sheet by hand: the update still lands on the right row.
    sheet.cells = [sheet.cells[0]!, sheet.cells[2]!, sheet.cells[1]!];
    await googleSheetsAdapter.upsertRows({ ...context(credentials), targetId: target.targetId, columns, rows: [{ rowKey: "isr_a", externalId: "isr_a", values: { name: "Ada L.", email: "" } }] });
    expect(google.rows(target.targetId)).toEqual([["isr_b", "=1+1", "grace@example.test"], ["isr_a", "Ada L.", ""]]);

    await googleSheetsAdapter.deleteRows({ ...context(credentials), targetId: target.targetId, columns, externalIds: ["isr_b", "isr_gone"] });
    expect(google.rows(target.targetId)).toEqual([["isr_a", "Ada L.", ""]]);
    // Every request carried the token in the header only.
    expect(google.requests.every((request) => !request.url.includes(credentials.accessToken))).toBe(true);
  });

  it("widens the grid for more columns and survives deleting every row of a full grid", async () => {
    const credentials = google.connect("organiser@example.test");
    const many = Array.from({ length: 30 }, (_, index) => ({ key: `answer:f${index}`, header: `Question ${index}` }));
    const target = await googleSheetsAdapter.ensureTarget({ ...context(credentials), targetId: null, title: "Wide", columns: columns });
    const sheet = google.sheet(target.targetId)!;
    sheet.columnCount = 3;
    sheet.rowCount = 1;
    await googleSheetsAdapter.prepareTarget({ ...context(credentials), targetId: target.targetId, columns: many, reset: false });
    expect(sheet.columnCount).toBe(31);
    await googleSheetsAdapter.upsertRows({ ...context(credentials), targetId: target.targetId, columns: many, rows: [{ rowKey: "isr_1", externalId: null, values: { "answer:f29": "last" } }] });
    expect(sheet.rowCount).toBe(2);
    await googleSheetsAdapter.deleteRows({ ...context(credentials), targetId: target.targetId, columns: many, externalIds: ["isr_1"] });
    expect(google.rows(target.targetId)).toEqual([]);
  });

  it("clears the tab on Resync and starts a new spreadsheet when the old one is gone", async () => {
    const credentials = google.connect("organiser@example.test");
    const target = await googleSheetsAdapter.ensureTarget({ ...context(credentials), targetId: null, title: "Event", columns });
    await googleSheetsAdapter.prepareTarget({ ...context(credentials), targetId: target.targetId, columns, reset: false });
    await googleSheetsAdapter.upsertRows({ ...context(credentials), targetId: target.targetId, columns, rows: [{ rowKey: "isr_a", externalId: null, values: { name: "Ada" } }] });
    const again = await googleSheetsAdapter.ensureTarget({ ...context(credentials), targetId: target.targetId, title: "Event", columns });
    expect(again.targetId).toBe(target.targetId);
    const reset = await googleSheetsAdapter.prepareTarget({ ...context(credentials), targetId: target.targetId, columns: [columns[0]!], reset: true });
    expect(reset.externalIdsValid).toBe(false);
    expect(google.rows(target.targetId)).toEqual([]);
    expect(google.header(target.targetId)).toEqual([KEY_COLUMN_HEADER, "Name"]);

    google.spreadsheets.delete(target.targetId);
    await expect(googleSheetsAdapter.upsertRows({ ...context(credentials), targetId: target.targetId, columns, rows: [{ rowKey: "isr_a", externalId: null, values: {} }] })).rejects.toMatchObject({ kind: "target_missing" });
    const replaced = await googleSheetsAdapter.ensureTarget({ ...context(credentials), targetId: target.targetId, title: "Event", columns });
    expect(replaced.targetId).not.toBe(target.targetId);

    // A deleted Registrations tab is also a missing target.
    google.spreadsheets.get(replaced.targetId)!.sheets.delete(0);
    await expect(googleSheetsAdapter.prepareTarget({ ...context(credentials), targetId: replaced.targetId, columns, reset: true })).rejects.toMatchObject({ kind: "target_missing" });
  });

  it("refuses a stored id that is not a spreadsheet id without calling Google", async () => {
    const credentials = google.connect("organiser@example.test");
    const before = google.requests.length;
    await expect(googleSheetsAdapter.deleteRows({ ...context(credentials), targetId: "../../drive/v3/files", columns, externalIds: ["isr"] })).rejects.toMatchObject({ kind: "target_missing" });
    expect(google.requests.length).toBe(before);
  });

  it("reports a rejected token for renewal and a rate limit with its wait", async () => {
    const credentials = google.connect("organiser@example.test");
    const target = await googleSheetsAdapter.ensureTarget({ ...context(credentials), targetId: null, title: "Event", columns });
    google.failNext((request) => request.url.includes(":getByDataFilter"), 429, { error: { status: "RESOURCE_EXHAUSTED" } }, { headers: { "Retry-After": "7" } });
    await expect(googleSheetsAdapter.upsertRows({ ...context(credentials), targetId: target.targetId, columns, rows: [{ rowKey: "isr_a", externalId: null, values: {} }] })).rejects.toMatchObject({ kind: "rate_limited", retryAfterMs: 7000 });
    google.accessTokens.clear();
    await expect(googleSheetsAdapter.upsertRows({ ...context(credentials), targetId: target.targetId, columns, rows: [{ rowKey: "isr_a", externalId: null, values: {} }] })).rejects.toMatchObject({ kind: "token_rejected" });
  });

  it("does not say a spreadsheet was deleted when Google refuses to create one", async () => {
    const credentials = google.connect("organiser@example.test");
    google.failNext((request) => request.method === "POST" && new URL(request.url).pathname === "/v4/spreadsheets", 403, { error: { status: "PERMISSION_DENIED", message: "storage quota" } });
    await expect(googleSheetsAdapter.ensureTarget({ ...context(credentials), targetId: null, title: "Event", columns })).rejects.toMatchObject({ kind: "transient" });
    expect(googleSheetsAdapter.externalIdIsRowKey).toBe(true);
  });

  it("links to the start route with the organisation and the connection to replace", () => {
    expect(googleSheetsAdapter.connectPath("fictional-club")).toBe("/api/integrations/google-sheets/start?organisation=fictional-club");
    expect(googleSheetsAdapter.connectPath("fictional-club", "conn_1")).toBe("/api/integrations/google-sheets/start?organisation=fictional-club&reconnect=conn_1");
  });
});

describe("sealed OAuth state", () => {
  const record = (overrides: Partial<GoogleSheetsOAuthState> = {}): GoogleSheetsOAuthState => ({
    v: 1,
    state: newOAuthState(),
    verifier: createPkcePair().verifier,
    userId: "user_1",
    organisationId: "org_1",
    reconnectId: null,
    issuedAt: Date.now(),
    ...overrides,
  });

  it("round-trips and hides the verifier", () => {
    const value = record();
    const sealed = sealOAuthState(value);
    expect(sealed).not.toContain(value.verifier);
    expect(sealed).not.toContain(value.state);
    expect(openOAuthState(sealed)).toEqual(value);
  });

  it("rejects altered, foreign or malformed cookies", () => {
    const sealed = sealOAuthState(record());
    const parts = sealed.split(".");
    // Flip a bit in the decoded bytes: rewriting the last characters can
    // leave them unchanged (already "AA") or touch only unused padding bits.
    const altered = Buffer.from(parts[3]!, "base64url");
    altered[0] = altered[0]! ^ 1;
    const tampered = [parts[0], parts[1], parts[2], altered.toString("base64url")].join(".");
    expect(openOAuthState(tampered)).toBeNull();
    expect(openOAuthState(undefined)).toBeNull();
    expect(openOAuthState("v1.a.b.c")).toBeNull();
    expect(openOAuthState(`${sealed}.extra`)).toBeNull();
    const key = process.env.MFA_ENCRYPTION_KEY;
    process.env.MFA_ENCRYPTION_KEY = Buffer.alloc(32, 6).toString("base64");
    try {
      expect(openOAuthState(sealed)).toBeNull();
    } finally {
      process.env.MFA_ENCRYPTION_KEY = key;
    }
  });

  it("compares states in constant time and expires after ten minutes", () => {
    const value = record();
    expect(stateMatches(value.state, value.state)).toBe(true);
    expect(stateMatches(value.state, `${value.state.slice(0, -1)}A` === value.state ? `${value.state.slice(0, -1)}B` : `${value.state.slice(0, -1)}A`)).toBe(false);
    expect(stateMatches(value.state, undefined)).toBe(false);
    expect(stateMatches(value.state, "short")).toBe(false);
    expect(isStateFresh(value)).toBe(true);
    expect(isStateFresh(record({ issuedAt: Date.now() - 11 * 60_000 }))).toBe(false);
    expect(isStateFresh(record({ issuedAt: Date.now() + 60_000 }))).toBe(false);
  });
});

describe("connection result notices", () => {
  it("shows fixed text for known codes only", () => {
    expect(googleConnectNotice("connected")?.tone).toBe("success");
    expect(googleConnectNotice("reauth")?.signInAgain).toBe(true);
    expect(googleConnectNotice("<script>")).toBeNull();
    expect(googleConnectNotice("__proto__")).toBeNull();
    expect(googleConnectNotice(["connected"])).toBeNull();
  });
});

describe("connect route responses", () => {
  it("sends Yuyu's own pages as a relative 303, sets the sealed cookie only when starting, and clears it on the callback", async () => {
    const { connectRedirect } = await import("@/lib/integrations/google/routeResponse");
    const back = connectRedirect({ redirect: "/dashboard/fictional-club/settings/integrations?google=failed" }, { clearState: true });
    expect(back.status).toBe(303);
    expect(back.headers.get("location")).toBe("/dashboard/fictional-club/settings/integrations?google=failed");
    expect(back.headers.get("cache-control")).toBe("no-store");
    expect(back.headers.get("referrer-policy")).toBe("no-referrer");
    expect(back.headers.get("set-cookie")).toMatch(/^yuyu-gsheets-oauth=;.*Max-Age=0/i);

    const start = connectRedirect({ redirect: "https://accounts.google.com/o/oauth2/v2/auth?state=x", state: "v1.sealed" });
    const cookie = start.headers.get("set-cookie") ?? "";
    expect(cookie).toContain("yuyu-gsheets-oauth=v1.sealed");
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=lax/i);
    expect(cookie).toContain("Path=/api/integrations/google-sheets");
    expect(cookie).toContain("Max-Age=600");

    expect(() => connectRedirect({ redirect: "//evil.example/" })).toThrow();
    expect(() => connectRedirect({ redirect: "https://evil.example/" })).toThrow();
  });
});
