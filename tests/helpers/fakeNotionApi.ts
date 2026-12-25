import { randomUUID } from "node:crypto";

/*
 * An in-memory stand-in for the parts of the Notion API Yuyu uses
 * (lib/integrations/notion/*), installed as `fetch`. It checks the pinned
 * host, the API version and the bearer or Basic credentials like Notion
 * does, and keeps databases and pages so tests can read what was written.
 */

export type FakeNotionPage = { id: string; databaseId: string | null; archived: boolean; properties: Record<string, unknown>; title: string };
export type FakeNotionDatabase = { id: string; parentPageId: string; title: string; archived: boolean; properties: Map<string, { id: string; name: string; type: string }> };

const compact = (id: string) => id.replace(/-/g, "").toLowerCase();
const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const error = (status: number, code: string, headers: Record<string, string> = {}) => json(status, { object: "error", status, code, message: `fake ${code}` }, headers);

function plain(value: unknown) {
  return Array.isArray(value) ? value.map((part) => (part as { text?: { content?: string } }).text?.content ?? "").join("") : "";
}

export function createFakeNotionApi(options: { tokens: string[]; app?: { clientId: string; clientSecret: string } }) {
  const tokens = new Set(options.tokens);
  /** Pages each token may open (shared with the integration), and their children. */
  const shared = new Map<string, Set<string>>();
  const pages = new Map<string, FakeNotionPage>();
  const databases = new Map<string, FakeNotionDatabase>();
  const codes = new Map<string, string>();
  const revoked: string[] = [];
  const requests: Array<{ method: string; path: string; body: unknown }> = [];
  let failNext: { status: number; code: string; headers?: Record<string, string> } | null = null;
  let failLater: { method: string; path: string; skip: number; status: number; code: string; headers?: Record<string, string> } | null = null;

  function addPage(title: string, sharedWith: string[] = []) {
    const id = randomUUID().replace(/-/g, "");
    pages.set(id, { id, databaseId: null, archived: false, properties: { title: { id: "title", type: "title", title: [{ plain_text: title }] } }, title });
    for (const token of sharedWith) share(token, id);
    return id;
  }

  function share(token: string, pageId: string) {
    if (!shared.has(token)) shared.set(token, new Set());
    shared.get(token)!.add(pageId);
  }

  function canOpen(token: string, id: string): boolean {
    const scope = shared.get(token);
    if (!scope) return false;
    if (scope.has(id)) return true;
    const page = pages.get(id);
    if (page?.databaseId) return canOpen(token, page.databaseId);
    const database = databases.get(id);
    return database ? canOpen(token, database.parentPageId) : false;
  }

  function databaseBody(database: FakeNotionDatabase) {
    return {
      object: "database",
      id: database.id,
      url: `https://www.notion.so/${database.id}`,
      archived: database.archived,
      title: [{ plain_text: database.title }],
      properties: Object.fromEntries([...database.properties.values()].map((property) => [property.name, { ...property, [property.type]: {} }])),
    };
  }

  function pageBody(page: FakeNotionPage) {
    return { object: "page", id: page.id, archived: page.archived, parent: page.databaseId ? { type: "database_id", database_id: page.databaseId } : { type: "workspace", workspace: true }, properties: page.properties };
  }

  function writeProperties(database: FakeNotionDatabase, properties: Record<string, unknown>) {
    for (const name of Object.keys(properties)) {
      if (![...database.properties.values()].some((property) => property.name === name)) return false;
    }
    return true;
  }

  async function handler(input: URL | string, init: RequestInit = {}): Promise<Response> {
    const url = new URL(String(input));
    if (url.origin !== "https://api.notion.com") throw new TypeError(`unexpected host ${url.origin}`);
    const headers = init.headers as Record<string, string>;
    if (headers["Notion-Version"] !== "2022-06-28") return error(400, "missing_version");
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ method, path: url.pathname, body });
    if (failNext) {
      const failure = failNext;
      failNext = null;
      return error(failure.status, failure.code, failure.headers);
    }
    if (failLater && failLater.method === method && failLater.path === url.pathname) {
      if (failLater.skip > 0) {
        failLater.skip -= 1;
      } else {
        const failure = failLater;
        failLater = null;
        return error(failure.status, failure.code, failure.headers);
      }
    }
    const auth = headers.Authorization ?? "";

    if (url.pathname === "/v1/oauth/token" || url.pathname === "/v1/oauth/revoke") {
      const expected = options.app ? `Basic ${Buffer.from(`${options.app.clientId}:${options.app.clientSecret}`).toString("base64")}` : null;
      if (!expected || auth !== expected) return error(401, "unauthorized");
      if (url.pathname === "/v1/oauth/revoke") {
        revoked.push(body.token);
        tokens.delete(body.token);
        return json(200, {});
      }
      const token = body.grant_type === "authorization_code" ? codes.get(body.code) : undefined;
      if (!token) return error(400, "invalid_grant");
      codes.delete(body.code);
      tokens.add(token);
      return json(200, { access_token: token, token_type: "bearer", bot_id: "bot", workspace_id: "ws-1", workspace_name: "Fictional Makers", owner: { type: "user" } });
    }

    const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    if (!tokens.has(token)) return error(401, "unauthorized");
    const parts = url.pathname.split("/").filter(Boolean);

    if (url.pathname === "/v1/users/me") return json(200, { object: "user", type: "bot", name: "Yuyu sync", bot: { owner: { type: "workspace", workspace: true }, workspace_name: "Fictional Makers" } });

    if (parts[1] === "databases" && parts.length === 2 && method === "POST") {
      const parentId = compact(body.parent.page_id);
      if (!canOpen(token, parentId) || !pages.has(parentId)) return error(404, "object_not_found");
      const id = randomUUID();
      const properties = new Map<string, { id: string; name: string; type: string }>();
      for (const [name, value] of Object.entries(body.properties as Record<string, Record<string, unknown>>)) {
        const type = Object.keys(value)[0]!;
        const propertyId = type === "title" ? "title" : randomUUID().slice(0, 4);
        properties.set(propertyId, { id: propertyId, name, type });
      }
      const database: FakeNotionDatabase = { id: compact(id), parentPageId: parentId, title: plain(body.title), archived: false, properties };
      databases.set(database.id, database);
      return json(200, { ...databaseBody(database), id });
    }

    if (parts[1] === "databases" && parts.length === 3) {
      const database = databases.get(compact(parts[2]!));
      if (!database || !canOpen(token, database.id)) return error(404, "object_not_found");
      if (method === "GET") return json(200, databaseBody(database));
      for (const [key, change] of Object.entries(body.properties as Record<string, Record<string, unknown> | null>)) {
        const property = database.properties.get(key) ?? [...database.properties.values()].find((candidate) => candidate.name === key);
        if (change === null) {
          if (property) database.properties.delete(property.id);
        } else if (property) {
          if (typeof change.name === "string") property.name = change.name;
          if ("rich_text" in change) property.type = "rich_text";
        } else {
          const id = randomUUID().slice(0, 4);
          database.properties.set(id, { id, name: key, type: Object.keys(change).find((type) => type !== "name") ?? "rich_text" });
        }
      }
      return json(200, databaseBody(database));
    }

    if (parts[1] === "pages" && parts.length === 2 && method === "POST") {
      const database = databases.get(compact(body.parent.database_id));
      if (!database || database.archived || !canOpen(token, database.id)) return error(404, "object_not_found");
      if (!writeProperties(database, body.properties)) return error(400, "validation_error");
      const id = randomUUID();
      const page: FakeNotionPage = { id: compact(id), databaseId: database.id, archived: false, properties: body.properties, title: "" };
      pages.set(page.id, page);
      return json(200, { ...pageBody(page), id });
    }

    if (parts[1] === "pages" && parts.length === 3) {
      const page = pages.get(compact(parts[2]!));
      if (!page || !canOpen(token, page.id)) return error(404, "object_not_found");
      if (method === "GET") return json(200, pageBody(page));
      if (page.archived && body.archived !== false) return error(400, "validation_error");
      if (body.archived === true) {
        page.archived = true;
        return json(200, pageBody(page));
      }
      const database = page.databaseId ? databases.get(page.databaseId) : null;
      if (body.properties && database && !writeProperties(database, body.properties)) return error(400, "validation_error");
      page.properties = { ...page.properties, ...body.properties };
      return json(200, pageBody(page));
    }

    return error(400, "invalid_request_url");
  }

  return {
    handler,
    addPage,
    share,
    pages,
    databases,
    revoked,
    requests,
    /** A code Notion would send back after the member approves, for this token. */
    issueCode(token: string) {
      const code = `code-${randomUUID()}`;
      codes.set(code, token);
      return code;
    },
    failNextRequest(status: number, code: string, headers?: Record<string, string>) {
      failNext = { status, code, headers };
    },
    /** Fail the (skip + 1)th request with this method and path from now on, once. */
    failRequestAfter(method: string, path: string, skip: number, status: number, code: string, headers?: Record<string, string>) {
      failLater = { method, path, skip, status, code, headers };
    },
    /** The pages of a database that are not archived, as property name → plain text, for the database's current properties. */
    rowsOf(databaseId: string) {
      const database = databases.get(compact(databaseId));
      const names = new Set([...(database?.properties.values() ?? [])].map((property) => property.name));
      return [...pages.values()]
        .filter((page) => page.databaseId === compact(databaseId) && !page.archived)
        .map((page) =>
          Object.fromEntries(
            Object.entries(page.properties)
              .filter(([name]) => names.has(name))
              .map(([name, value]) => [name, plain((value as { title?: unknown }).title ?? (value as { rich_text?: unknown }).rich_text)]),
          ),
        );
    },
    archivedCount(databaseId: string) {
      return [...pages.values()].filter((page) => page.databaseId === compact(databaseId) && page.archived).length;
    },
  };
}

export type FakeNotionApi = ReturnType<typeof createFakeNotionApi>;
