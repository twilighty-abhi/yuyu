import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Notion sync (docs/INTEGRATIONS.md, "Notion"): page links and ids, property
 * names and schema changes, literal values, the signed OAuth state, and the
 * adapter against a stubbed Notion API (host pinning, headers, error kinds
 * without Notion's text, page writes, archiving, revocation).
 */

const app = vi.hoisted(() => ({ value: null as { clientId: string; clientSecret: string } | null }));
vi.mock("@/lib/integrations/notion/settings", () => ({
  NOTION_CALLBACK_PATH: "/api/integrations/notion/callback",
  getNotionApp: async () => app.value,
  notionRedirectUri: () => "https://events.example.test/api/integrations/notion/callback",
}));

import { IntegrationPartialWriteError, IntegrationProviderError } from "@/lib/integrations/adapter";
import { normaliseNotionId, parseNotionPageLink, safeNotionUrl } from "@/lib/integrations/notion/ids";
import {
  managedNotionPropertyIds,
  notionPageProperties,
  notionPropertyNames,
  notionTitle,
  planNotionSchema,
  readNotionManagedIds,
  writeNotionManagedIds,
} from "@/lib/integrations/notion/schema";
import { createNotionOAuthState, notionAuthorizeUrl, readNotionOAuthState } from "@/lib/integrations/notion/oauth";
import { forgetNotionSchemaCacheForTests, notionAdapter } from "@/lib/integrations/notion/adapter";
import { notionConnectError } from "@/lib/integrations/notion/messages";

const PAGE = "0123456789abcdef0123456789abcdef";
const DB = "fedcba9876543210fedcba9876543210";
const PAGE_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const PAGE_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const dashed = (id: string) => `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`;

describe("Notion ids and links", () => {
  it("reads page links and bare ids, and nothing else", () => {
    expect(parseNotionPageLink(`https://www.notion.so/acme/Event-guests-${PAGE}`)).toBe(PAGE);
    expect(parseNotionPageLink(`https://www.notion.so/Event-guests-${PAGE}?pvs=4`)).toBe(PAGE);
    expect(parseNotionPageLink(`https://acme.notion.site/${dashed(PAGE)}`)).toBe(PAGE);
    expect(parseNotionPageLink(`https://www.notion.so/${DB}?v=1234&p=${PAGE}`)).toBe(PAGE);
    expect(parseNotionPageLink(PAGE.toUpperCase())).toBe(PAGE);
    expect(parseNotionPageLink(dashed(PAGE))).toBe(PAGE);
    expect(parseNotionPageLink(` ${PAGE} `)).toBe(PAGE);
    // Not Notion, not https, credentials in the URL, or no id.
    expect(parseNotionPageLink(`https://notion.so.example.test/${PAGE}`)).toBeNull();
    expect(parseNotionPageLink(`http://www.notion.so/${PAGE}`)).toBeNull();
    expect(parseNotionPageLink(`https://user:pw@www.notion.so/${PAGE}`)).toBeNull();
    expect(parseNotionPageLink("https://www.notion.so/Just-a-title")).toBeNull();
    expect(parseNotionPageLink(`${PAGE}0`)).toBeNull();
    expect(parseNotionPageLink("")).toBeNull();
    expect(parseNotionPageLink(42)).toBeNull();
  });

  it("normalises ids and keeps only Notion https links for display", () => {
    expect(normaliseNotionId(dashed(DB).toUpperCase())).toBe(DB);
    expect(normaliseNotionId("../../v1/users")).toBeNull();
    expect(safeNotionUrl(`https://www.notion.so/${DB}`)).toBe(`https://www.notion.so/${DB}`);
    expect(safeNotionUrl("javascript:alert(1)")).toBeNull();
    expect(safeNotionUrl(`https://evil.example.test/${DB}`)).toBeNull();
  });

  it("maps callback error codes to fixed messages only", () => {
    expect(notionConnectError("denied")).toMatch(/not granted/);
    expect(notionConnectError("<script>")).toBeNull();
    expect(notionConnectError("toString")).toBeNull();
  });
});

describe("Notion database shape", () => {
  const columns = (headers: string[]) => headers.map((header, index) => ({ key: `k${index}`, header }));

  it("names properties uniquely, never empty and at most 100 characters", () => {
    expect(notionPropertyNames(columns(["Name", "Email", "name", "", "  Line\nbreak  "]))).toEqual(["Name", "Email", "name (2)", "Column 4", "Line break"]);
    const long = notionPropertyNames(columns(["x".repeat(150), "x".repeat(150)]));
    expect(long[0]).toHaveLength(100);
    expect(long[1]).toHaveLength(100);
    expect(long[1]!.endsWith(" (2)")).toBe(true);
  });

  it("writes values as literal plain text, the first column as the title", () => {
    const cols = columns(["Name", "Notes"]);
    const props = notionPageProperties(["Name", "Notes"], cols, { k0: "=HYPERLINK(\"x\")", k1: "**bold** @mention <b>" });
    expect(props).toEqual({
      Name: { title: [{ type: "text", text: { content: "=HYPERLINK(\"x\")" } }] },
      Notes: { rich_text: [{ type: "text", text: { content: "**bold** @mention <b>" } }] },
    });
    // An empty or missing value clears the cell.
    expect(notionPageProperties(["Name", "Notes"], cols, { k0: "" })).toEqual({ Name: { title: [] }, Notes: { rich_text: [] } });
    expect(notionTitle("\u0007")).toEqual([{ type: "text", text: { content: "Registrations" } }]);
  });

  const existing = [
    { id: "title", name: "Name", type: "title" },
    { id: "a", name: "Email", type: "rich_text" },
    { id: "b", name: "Dietary needs", type: "rich_text" },
  ];

  const ours = new Set(["a", "b"]);
  const plan = (props: typeof existing, names: string[], reset: boolean, managed: ReadonlySet<string> = ours) => planNotionSchema(props, names, { reset, managed });

  it("changes nothing when the database already matches", () => {
    expect(plan(existing, ["Name", "Email", "Dietary needs"], false)).toEqual([]);
    expect(plan(existing, ["Name", "Email", "Dietary needs"], true)).toEqual([]);
  });

  it("adds new columns, keeps old ones until Resync, and removes them on Resync", () => {
    expect(plan(existing, ["Name", "Email", "Team"], false)).toEqual([{ Team: { rich_text: {} } }]);
    expect(plan(existing, ["Name", "Email", "Team"], true)).toEqual([{ b: null, Team: { rich_text: {} } }]);
  });

  it("never removes or retypes properties the organiser added in Notion, even on Resync", () => {
    const withOrganiserColumns = [
      ...existing,
      { id: "s", name: "Status", type: "select" },
      { id: "c", name: "Contacted", type: "checkbox" },
      { id: "n", name: "Notes", type: "rich_text" },
    ];
    // Resync (and every column change) keeps the organiser's select, checkbox and text notes.
    expect(plan(withOrganiserColumns, ["Name", "Email"], true)).toEqual([{ b: null }]);
    expect(plan(withOrganiserColumns, ["Name", "Email", "Dietary needs"], true)).toEqual([]);
    // Without stored ids (nothing known to be Yuyu's), nothing is removed at all.
    expect(plan(withOrganiserColumns, ["Name", "Email"], true, new Set())).toEqual([]);
    // A column of Yuyu's that the organiser turned into another type is theirs to keep once it is no longer chosen.
    expect(plan([...existing.slice(0, 2), { id: "b", name: "Dietary needs", type: "multi_select" }], ["Name", "Email"], true)).toEqual([]);
  });

  it("turns a column of Yuyu's changed to another type in Notion back into text", () => {
    expect(plan([...existing.slice(0, 2), { id: "b", name: "Dietary needs", type: "select" }], ["Name", "Email", "Dietary needs"], false)).toEqual([{ b: { rich_text: {} } }]);
  });

  it("moves an organiser's property of another type out of a column's way instead of retyping it", () => {
    const props = [...existing.slice(0, 2), { id: "s", name: "Dietary needs", type: "select" }, { id: "x", name: "Dietary needs (2)", type: "rich_text" }];
    expect(plan(props, ["Name", "Email", "Dietary needs"], false)).toEqual([{ s: { name: "Dietary needs (3)" } }, { "Dietary needs": { rich_text: {} } }]);
    // An organiser's text property under a column's name is simply used.
    expect(plan([...existing.slice(0, 2), { id: "t", name: "Team", type: "rich_text" }], ["Name", "Email", "Team"], false)).toEqual([]);
  });

  it("renames the title first when the name it gives up is added as a column", () => {
    const emailTitle = [{ id: "title", name: "Email", type: "title" }];
    expect(plan(emailTitle, ["Name", "Email"], false)).toEqual([{ title: { name: "Name" } }, { Email: { rich_text: {} } }]);
    expect(plan(emailTitle, ["Name", "Team"], false)).toEqual([{ title: { name: "Name" }, Team: { rich_text: {} } }]);
  });

  it("removes a property of Yuyu's holding the new title's name, and moves an organiser's aside", () => {
    const props = [{ id: "title", name: "Email", type: "title" }, { id: "n", name: "Name", type: "rich_text" }];
    expect(plan(props, ["Name", "Email"], false, new Set(["n"]))).toEqual([{ n: null }, { title: { name: "Name" } }, { Email: { rich_text: {} } }]);
    expect(plan(props, ["Name", "Email"], false, new Set())).toEqual([{ n: { name: "Name (2)" } }, { title: { name: "Name" } }, { Email: { rich_text: {} } }]);
  });

  it("stores and reads the ids of the properties Yuyu manages, ignoring anything else", () => {
    expect([...readNotionManagedIds(writeNotionManagedIds(["a", "b", "a"]))]).toEqual(["a", "b"]);
    expect(readNotionManagedIds(null).size).toBe(0);
    expect(readNotionManagedIds("not json").size).toBe(0);
    expect(readNotionManagedIds(JSON.stringify({ notionProperties: [1, "", "x".repeat(61), "ok"] }))).toEqual(new Set(["ok"]));
    expect(writeNotionManagedIds(Array.from({ length: 500 }, (_, index) => `id-${index}`)).length).toBeLessThanOrEqual(8000);
    const after = [...existing, { id: "s", name: "Status", type: "select" }, { id: "n", name: "Notes", type: "rich_text" }];
    expect(managedNotionPropertyIds(after, ["Name", "Email"], new Set(["b", "gone"]))).toEqual(["a", "b"]);
  });
});

describe("Notion OAuth state", () => {
  const previous = process.env.AUTH_SECRET;
  beforeEach(() => {
    process.env.AUTH_SECRET = "x".repeat(40);
  });
  afterEach(() => {
    process.env.AUTH_SECRET = previous;
  });
  const input = { userId: "user_1", authenticatedAt: 1_700_000_000_000, organisationId: "org_1", parentPageId: PAGE, reconnectId: null };

  it("round-trips only with the matching state, signature and time", () => {
    const now = 1_700_000_100_000;
    const { nonce, cookie } = createNotionOAuthState(input, now);
    expect(nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(readNotionOAuthState(cookie, nonce, now + 1000)).toMatchObject({ ...input, nonce });
    expect(readNotionOAuthState(cookie, `${nonce.slice(0, -1)}${nonce.endsWith("A") ? "B" : "A"}`, now)).toBeNull();
    expect(readNotionOAuthState(cookie, null, now)).toBeNull();
    expect(readNotionOAuthState(undefined, nonce, now)).toBeNull();
    // Ten minutes, then never.
    expect(readNotionOAuthState(cookie, nonce, now + 10 * 60_000)).toBeNull();
    // A payload changed by the browser fails the signature.
    const [payload, signature] = cookie.split(".");
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload!, "base64url").toString()), organisationId: "org_2" })).toString("base64url");
    expect(readNotionOAuthState(`${forged}.${signature}`, nonce, now)).toBeNull();
    // A different AUTH_SECRET does not accept it.
    process.env.AUTH_SECRET = "y".repeat(40);
    expect(readNotionOAuthState(cookie, nonce, now)).toBeNull();
  });

  it("sends the member to Notion's own authorize page", () => {
    const url = new URL(notionAuthorizeUrl("client-1", "https://events.example.test/api/integrations/notion/callback", "abc"));
    expect(url.origin).toBe("https://api.notion.com");
    expect(url.pathname).toBe("/v1/oauth/authorize");
    expect(Object.fromEntries(url.searchParams)).toEqual({ client_id: "client-1", response_type: "code", owner: "user", redirect_uri: "https://events.example.test/api/integrations/notion/callback", state: "abc" });
  });
});

type Call = { url: string; method: string; headers: Record<string, string>; body: unknown; redirect: string | undefined };

describe("Notion adapter", () => {
  let calls: Call[] = [];
  let respond: (call: Call) => { status: number; body?: unknown; headers?: Record<string, string> };
  const credentials = { accessToken: "ntn_test-token-value-0000000000", extra: { mode: "internal", parentPageId: PAGE } };
  const signal = () => AbortSignal.timeout(5000);
  const columns = [
    { key: "name", header: "Name" },
    { key: "email", header: "Email" },
  ];

  beforeEach(() => {
    calls = [];
    app.value = null;
    forgetNotionSchemaCacheForTests();
    vi.stubGlobal("fetch", async (input: URL | string, init: RequestInit) => {
      const call: Call = {
        url: String(input),
        method: init.method ?? "GET",
        headers: init.headers as Record<string, string>,
        body: init.body ? JSON.parse(String(init.body)) : undefined,
        redirect: init.redirect,
      };
      calls.push(call);
      const answer = respond(call);
      return new Response(answer.body === undefined ? null : JSON.stringify(answer.body), { status: answer.status, headers: { "content-type": "application/json", ...answer.headers } });
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const database = { object: "database", id: dashed(DB), url: `https://www.notion.so/${DB}`, title: [{ plain_text: "Meetup registrations" }], properties: { Name: { id: "title", name: "Name", type: "title" }, Email: { id: "e", name: "Email", type: "rich_text" } } };

  it("creates the database in the chosen page, pinned to api.notion.com", async () => {
    respond = () => ({ status: 200, body: database });
    const target = await notionAdapter.ensureTarget({ credentials, signal: signal(), targetId: null, title: "Meetup registrations", columns });
    // The text property it created is remembered as Yuyu's.
    expect(target).toEqual({ targetId: DB, targetLabel: "Meetup registrations", targetUrl: `https://www.notion.so/${DB}`, targetState: JSON.stringify({ notionProperties: ["e"] }) });
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call!.url).toBe("https://api.notion.com/v1/databases");
    expect(call!.method).toBe("POST");
    expect(call!.redirect).toBe("error");
    expect(call!.headers).toMatchObject({ Authorization: `Bearer ${credentials.accessToken}`, "Notion-Version": "2022-06-28" });
    expect(call!.body).toEqual({
      parent: { type: "page_id", page_id: PAGE },
      title: [{ type: "text", text: { content: "Meetup registrations" } }],
      properties: { Name: { title: {} }, Email: { rich_text: {} } },
    });
    // The schema is known now: preparing it needs no request.
    await expect(notionAdapter.prepareTarget({ credentials, signal: signal(), targetId: DB, columns, reset: false })).resolves.toEqual({ externalIdsValid: true });
    expect(calls).toHaveLength(1);
  });

  it("maps Notion's answers to the framework's kinds without quoting Notion", async () => {
    const cases: Array<[number, string, Record<string, string> | undefined, string]> = [
      [401, "unauthorized", undefined, "auth"],
      [403, "restricted_resource", undefined, "target_missing"],
      [404, "object_not_found", undefined, "target_missing"],
      [429, "rate_limited", { "retry-after": "7" }, "rate_limited"],
      [500, "internal_server_error", undefined, "transient"],
      [400, "validation_error", undefined, "transient"],
    ];
    for (const [status, code, headers, kind] of cases) {
      forgetNotionSchemaCacheForTests();
      respond = () => ({ status, headers, body: { object: "error", status, code, message: "Guest Ada Lovelace ada@example.test secret_leak" } });
      const error = await notionAdapter.ensureTarget({ credentials, signal: signal(), targetId: null, title: "T", columns }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(IntegrationProviderError);
      expect((error as IntegrationProviderError).kind).toBe(kind);
      expect((error as Error).message).not.toMatch(/Ada|example\.test|secret_leak/);
      if (kind === "rate_limited") expect((error as IntegrationProviderError).retryAfterMs).toBe(7000);
    }
  });

  it("creates new pages and updates stored ones in place", async () => {
    respond = (call) => {
      if (call.method === "GET") return { status: 200, body: database };
      if (call.method === "POST") return { status: 200, body: { object: "page", id: dashed(PAGE_B), parent: { type: "database_id", database_id: dashed(DB) } } };
      return { status: 200, body: { object: "page", id: dashed(PAGE_A), parent: { type: "database_id", database_id: dashed(DB) } } };
    };
    const written = await notionAdapter.upsertRows({
      credentials,
      signal: signal(),
      targetId: DB,
      columns,
      rows: [
        { rowKey: "r1", externalId: PAGE_A, values: { name: "Ada", email: "ada@example.test" } },
        { rowKey: "r2", externalId: null, values: { name: "Grace", email: "" } },
      ],
    });
    expect(written).toEqual([{ rowKey: "r1", externalId: PAGE_A }, { rowKey: "r2", externalId: PAGE_B }]);
    expect(calls.map((call) => `${call.method} ${new URL(call.url).pathname}`)).toEqual([`GET /v1/databases/${DB}`, `PATCH /v1/pages/${PAGE_A}`, "POST /v1/pages"]);
    expect(calls[2]!.body).toEqual({ parent: { database_id: DB }, properties: { Name: { title: [{ type: "text", text: { content: "Grace" } }] }, Email: { rich_text: [] } } });
  });

  it("writes a new page when the stored one was deleted, trashed or belongs to a replaced database", async () => {
    let patches = 0;
    respond = (call) => {
      const path = new URL(call.url).pathname;
      if (path === `/v1/databases/${DB}`) return { status: 200, body: database };
      if (call.method === "PATCH" && path === `/v1/pages/${PAGE_A}`) return { status: 404, body: { code: "object_not_found" } };
      if (call.method === "PATCH") {
        patches += 1;
        return patches === 1
          ? { status: 400, body: { code: "validation_error" } }
          : { status: 200, body: { id: PAGE_B, parent: { database_id: "11111111111111111111111111111111" } } };
      }
      if (call.method === "GET") return { status: 200, body: { id: PAGE_B, archived: true, parent: { database_id: DB } } };
      return { status: 200, body: { id: dashed(PAGE), parent: { database_id: DB } } };
    };
    const rows = [
      { rowKey: "deleted", externalId: PAGE_A, values: { name: "Ada" } },
      { rowKey: "trashed", externalId: PAGE_B, values: { name: "Grace" } },
      { rowKey: "elsewhere", externalId: PAGE_B, values: { name: "Lynn" } },
    ];
    const written = await notionAdapter.upsertRows({ credentials, signal: signal(), targetId: DB, columns, rows });
    expect(written).toEqual(rows.map((row) => ({ rowKey: row.rowKey, externalId: PAGE })));
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(3);
  });

  it("reports the pages already written when a later one fails, with the failure's kind, so none is created twice", async () => {
    const cases: Array<[number, string, Record<string, string> | undefined, string]> = [
      [503, "service_unavailable", undefined, "transient"],
      [429, "rate_limited", { "retry-after": "30" }, "rate_limited"],
      [401, "unauthorized", undefined, "auth"],
    ];
    for (const [status, code, headers, kind] of cases) {
      forgetNotionSchemaCacheForTests();
      let posts = 0;
      respond = (call) => {
        if (call.method === "GET") return { status: 200, body: database };
        posts += 1;
        return posts === 1 ? { status: 200, body: { id: PAGE_A, parent: { database_id: DB } } } : { status, headers, body: { code } };
      };
      const error = await notionAdapter
        .upsertRows({
          credentials,
          signal: signal(),
          targetId: DB,
          columns,
          rows: [
            { rowKey: "r1", externalId: null, values: { name: "Ada" } },
            { rowKey: "r2", externalId: null, values: { name: "Grace" } },
          ],
        })
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(IntegrationPartialWriteError);
      expect((error as IntegrationPartialWriteError).written).toEqual([{ rowKey: "r1", externalId: PAGE_A }]);
      const failure = (error as IntegrationPartialWriteError).failure as IntegrationProviderError;
      expect(failure).toBeInstanceOf(IntegrationProviderError);
      expect(failure.kind).toBe(kind);
      if (kind === "rate_limited") expect(failure.retryAfterMs).toBe(30_000);
    }
  });

  it("takes quota for every request beyond the ones the worker paid for", async () => {
    let taken = 0;
    const takeQuota = async (units: number) => {
      taken += units;
    };
    respond = (call) => (call.method === "GET" ? { status: 200, body: database } : { status: 200, body: { id: PAGE_A, parent: { database_id: DB } } });
    const rows = [
      { rowKey: "r1", externalId: null, values: { name: "Ada" } },
      { rowKey: "r2", externalId: null, values: { name: "Grace" } },
    ];
    // Two rows paid for, plus the schema read before the batch.
    await notionAdapter.upsertRows({ credentials, signal: signal(), takeQuota, targetId: DB, columns, rows });
    expect(calls).toHaveLength(3);
    expect(taken).toBe(1);

    // When the minute is spent part-way, the pages written so far are reported with the stop.
    forgetNotionSchemaCacheForTests();
    calls = [];
    const stop = new Error("quota spent");
    const error = await notionAdapter
      .upsertRows({
        credentials,
        signal: signal(),
        takeQuota: async () => {
          throw stop;
        },
        targetId: DB,
        columns,
        rows,
      })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(IntegrationPartialWriteError);
    expect((error as IntegrationPartialWriteError).written).toEqual([{ rowKey: "r1", externalId: PAGE_A }]);
    expect((error as IntegrationPartialWriteError).failure).toBe(stop);
    expect(calls).toHaveLength(2);

    // Re-creating a deleted database costs a second request.
    taken = 0;
    calls = [];
    respond = (call) => (call.method === "GET" ? { status: 404, body: { code: "object_not_found" } } : { status: 200, body: { ...database, id: PAGE_B } });
    await notionAdapter.ensureTarget({ credentials, signal: signal(), takeQuota, targetId: DB, title: "Meetup registrations", columns });
    expect(calls).toHaveLength(2);
    expect(taken).toBe(1);
  });

  it("archives removed registrations' pages; pages already gone are fine", async () => {
    respond = (call) => (new URL(call.url).pathname.endsWith(PAGE_B) ? { status: 404, body: { code: "object_not_found" } } : { status: 200, body: { id: PAGE_A, archived: true } });
    await notionAdapter.deleteRows({ credentials, signal: signal(), targetId: DB, columns, externalIds: [PAGE_A, PAGE_B, "../users/me"] });
    expect(calls.map((call) => [call.method, new URL(call.url).pathname, call.body])).toEqual([
      ["PATCH", `/v1/pages/${PAGE_A}`, { archived: true }],
      ["PATCH", `/v1/pages/${PAGE_B}`, { archived: true }],
    ]);
  });

  it("re-creates a deleted database on Resync and forgets the old page ids", async () => {
    respond = (call) => (call.method === "GET" ? { status: 404, body: { code: "object_not_found" } } : { status: 200, body: { ...database, id: PAGE_B } });
    const target = await notionAdapter.ensureTarget({ credentials, signal: signal(), targetId: DB, title: "Meetup registrations", columns });
    expect(target.targetId).toBe(PAGE_B);
    await expect(notionAdapter.prepareTarget({ credentials, signal: signal(), targetId: PAGE_B, columns, reset: true })).resolves.toEqual({ externalIdsValid: false });
  });

  it("revokes OAuth grants with the instance app; internal tokens are revoked in Notion", async () => {
    respond = () => ({ status: 200, body: {} });
    await expect(notionAdapter.revoke({ credentials, signal: signal() })).rejects.toBeInstanceOf(IntegrationProviderError);
    expect(calls).toHaveLength(0);
    app.value = { clientId: "client-1", clientSecret: "secret-1" };
    await notionAdapter.revoke({ credentials: { accessToken: "oauth-token", extra: { mode: "oauth", parentPageId: PAGE } }, signal: signal() });
    expect(calls[0]!.url).toBe("https://api.notion.com/v1/oauth/revoke");
    expect(calls[0]!.headers.Authorization).toBe(`Basic ${Buffer.from("client-1:secret-1").toString("base64")}`);
    expect(calls[0]!.body).toEqual({ token: "oauth-token" });
  });

  it("refreshes only tokens that say when they expire, and links connect pages per organisation", () => {
    const now = new Date("2027-01-01T00:00:00Z");
    expect(notionAdapter.needsRefresh!({ accessToken: "a" }, now)).toBe(false);
    expect(notionAdapter.needsRefresh!({ accessToken: "a", refreshToken: "r", expiresAt: "2027-01-01T00:01:00.000Z" }, now)).toBe(true);
    expect(notionAdapter.needsRefresh!({ accessToken: "a", refreshToken: "r", expiresAt: "2027-01-01T01:00:00.000Z" }, now)).toBe(false);
    expect(notionAdapter.connectPath("acme", "conn 1")).toBe("/dashboard/acme/settings/integrations/notion?reconnect=conn%201");
    expect(notionAdapter.quota.rowsPerRequest).toBe(1);
  });
});
