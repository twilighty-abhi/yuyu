import "server-only";

import {
  IntegrationPartialWriteError,
  IntegrationProviderError,
  type IntegrationAdapter,
  type IntegrationCallContext,
  type IntegrationColumn,
  type IntegrationTarget,
} from "@/lib/integrations/adapter";
import type { IntegrationCredentials } from "@/lib/integrations/credentials";
import { NotionApiError, notionRequest, type NotionRequest } from "@/lib/integrations/notion/api";
import { normaliseNotionId, safeNotionUrl } from "@/lib/integrations/notion/ids";
import { refreshNotionToken, revokeNotionToken } from "@/lib/integrations/notion/oauth";
import {
  managedNotionPropertyIds,
  newDatabaseProperties,
  notionPageProperties,
  notionPropertyNames,
  notionSchemaSignature,
  notionTitle,
  planNotionSchema,
  readNotionManagedIds,
  writeNotionManagedIds,
  type NotionPropertyInfo,
} from "@/lib/integrations/notion/schema";
import { getNotionApp } from "@/lib/integrations/notion/settings";

/*
 * The Notion provider (docs/INTEGRATIONS.md, "Notion"; roadmap 7.2). Each
 * sync is a Notion database that Yuyu creates inside the page the organiser
 * chose when connecting, one page (database row) per registration. A
 * removed registration's page is archived (moved to Notion's trash), not
 * deleted for good. Notion takes one page per request, so `rowsPerRequest`
 * is 1 and the budgets stay under Notion's average of three requests a
 * second per integration. Every request counts against them: the worker
 * pays for one request per call or row, and any request beyond those (a
 * schema read before a batch, a retry after a refused write, a check on a
 * stored page, creating a database again) is taken through `takeQuota`.
 *
 * The sync's target state holds the ids of the database properties Yuyu
 * created or adopted for its columns; only those are ever removed or
 * retyped, so properties the organiser adds in Notion keep their values
 * (see planNotionSchema).
 *
 * Credentials: `accessToken` (an OAuth token from the instance's Notion app,
 * or an internal integration token the owner pasted), optional
 * `refreshToken`/`expiresAt`, and `extra.mode` ("oauth" or "internal") and
 * `extra.parentPageId`.
 */

export type NotionConnectionMode = "oauth" | "internal";

const SCHEMA_CACHE_KEY = Symbol.for("yuyu.integrations.notionSchemaCache");
const SCHEMA_CACHE_MAX = 1000;

type SchemaCache = { checked: Map<string, string>; recreated: Set<string> };

/**
 * Which databases this process has already brought in line with which
 * property names, so a pass does not read the schema before every batch;
 * and which were created this pass in place of a deleted one, so their old
 * page ids are not reused. Only an optimisation: a miss reads the schema.
 */
function schemaCache(): SchemaCache {
  const g = globalThis as typeof globalThis & { [SCHEMA_CACHE_KEY]?: SchemaCache };
  g[SCHEMA_CACHE_KEY] ??= { checked: new Map(), recreated: new Set() };
  return g[SCHEMA_CACHE_KEY];
}

function remember(databaseId: string, signature: string) {
  const cache = schemaCache();
  cache.checked.delete(databaseId);
  cache.checked.set(databaseId, signature);
  while (cache.checked.size > SCHEMA_CACHE_MAX) cache.checked.delete(cache.checked.keys().next().value!);
}

export function forgetNotionSchemaCacheForTests() {
  const cache = schemaCache();
  cache.checked.clear();
  cache.recreated.clear();
}

const DATABASE_GONE = "The Notion database was deleted or is no longer shared with Yuyu. Share it with the integration again, or press Resync to create a new one.";
const PARENT_GONE = "Yuyu can no longer open the Notion page it creates databases in. Share the page with the integration again, or connect again with another page.";
const NO_CAPABILITY = "The Notion integration is not allowed to read, insert or update content. Turn those capabilities on in Notion, then press Resync.";

/** Turn a Notion failure into the framework's error kinds, with a short message that never quotes Notion. */
function providerError(error: unknown, notFoundMessage = DATABASE_GONE): unknown {
  if (!(error instanceof NotionApiError)) return error;
  switch (true) {
    case error.status === 401:
      return new IntegrationProviderError("auth", "Notion refused Yuyu's sign-in; connect the account again");
    case error.status === 403:
      return new IntegrationProviderError("target_missing", NO_CAPABILITY);
    case error.status === 404:
      return new IntegrationProviderError("target_missing", notFoundMessage);
    case error.status === 429:
      return new IntegrationProviderError("rate_limited", "Notion asked Yuyu to slow down", error.retryAfterMs);
    case error.status === 400:
      return new IntegrationProviderError("transient", "Notion refused the change; Yuyu will try again");
    case error.status === 0:
      return new IntegrationProviderError("transient", "Notion could not be reached; Yuyu will try again");
    default:
      return new IntegrationProviderError("transient", "Notion is unavailable; Yuyu will try again");
  }
}

function bearer(credentials: IntegrationCredentials) {
  return { bearer: credentials.accessToken };
}

/**
 * One adapter call's way to Notion: `prepaid` requests were already taken
 * from the quota by the worker, and every request after those is taken
 * through `takeQuota` first (which ends the pass when the minute is spent).
 */
type NotionCall = { credentials: IntegrationCredentials; signal: AbortSignal; spend: () => Promise<void> };

function notionCall(context: IntegrationCallContext, prepaid: number): NotionCall {
  let left = prepaid;
  return {
    credentials: context.credentials,
    signal: context.signal,
    spend: async () => {
      if (left > 0) {
        left -= 1;
        return;
      }
      await context.takeQuota?.(1);
    },
  };
}

async function request<T = Record<string, unknown>>(call: NotionCall, options: Omit<NotionRequest, "auth" | "signal">) {
  await call.spend();
  return notionRequest<T>({ ...options, auth: bearer(call.credentials), signal: call.signal });
}

function modeOf(credentials: IntegrationCredentials): NotionConnectionMode {
  return credentials.extra?.mode === "oauth" ? "oauth" : "internal";
}

function checkedId(value: string, message = DATABASE_GONE) {
  const id = normaliseNotionId(value);
  if (!id) throw new IntegrationProviderError("target_missing", message);
  return id;
}

type DatabaseObject = { id?: unknown; url?: unknown; archived?: unknown; in_trash?: unknown; title?: unknown; properties?: unknown };
type PageObject = { id?: unknown; archived?: unknown; in_trash?: unknown; parent?: { type?: unknown; database_id?: unknown } };

function databaseProperties(database: DatabaseObject): NotionPropertyInfo[] {
  if (!database.properties || typeof database.properties !== "object") return [];
  return Object.entries(database.properties as Record<string, unknown>).flatMap(([key, value]) => {
    if (!value || typeof value !== "object") return [];
    const property = value as { id?: unknown; name?: unknown; type?: unknown };
    return typeof property.id === "string" && typeof property.type === "string" ? [{ id: property.id, name: typeof property.name === "string" ? property.name : key, type: property.type }] : [];
  });
}

function plainTitle(value: unknown): string {
  if (!Array.isArray(value)) return "";
  return value
    .map((part) => (part && typeof part === "object" && typeof (part as { plain_text?: unknown }).plain_text === "string" ? (part as { plain_text: string }).plain_text : ""))
    .join("")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim()
    .slice(0, 200);
}

function isGone(object: { archived?: unknown; in_trash?: unknown }) {
  return object.archived === true || object.in_trash === true;
}

function toTarget(database: DatabaseObject, fallbackTitle: string): IntegrationTarget {
  const id = normaliseNotionId(database.id);
  if (!id) throw new IntegrationProviderError("transient", "Notion sent an unexpected answer; Yuyu will try again");
  return { targetId: id, targetLabel: plainTitle(database.title) || fallbackTitle.slice(0, 200), targetUrl: safeNotionUrl(database.url) };
}

async function retrieveDatabase(call: NotionCall, databaseId: string) {
  return request<DatabaseObject>(call, { method: "GET", path: `/v1/databases/${databaseId}` });
}

async function createDatabase(call: NotionCall, title: string, columns: readonly IntegrationColumn[]): Promise<IntegrationTarget> {
  const parentPageId = normaliseNotionId(call.credentials.extra?.parentPageId);
  if (!parentPageId) throw new IntegrationProviderError("target_missing", PARENT_GONE);
  const names = notionPropertyNames(columns);
  let database: DatabaseObject;
  try {
    database = await request<DatabaseObject>(call, {
      method: "POST",
      path: "/v1/databases",
      body: { parent: { type: "page_id", page_id: parentPageId }, title: notionTitle(title), properties: newDatabaseProperties(names) },
    });
  } catch (error) {
    throw providerError(error, PARENT_GONE);
  }
  const target = toTarget(database, title);
  remember(target.targetId, notionSchemaSignature(names));
  // Every text property of a new database is one of Yuyu's columns.
  return { ...target, targetState: writeNotionManagedIds(managedNotionPropertyIds(databaseProperties(database), names, new Set())) };
}

/**
 * Bring the database's properties in line with the columns (see
 * planNotionSchema). Returns the property names, and the managed property
 * ids afterwards when the schema was read (null when this process already
 * knew it was in line).
 */
async function alignSchema(call: NotionCall, databaseId: string, columns: readonly IntegrationColumn[], options: { reset: boolean; managed: ReadonlySet<string> }) {
  const names = notionPropertyNames(columns);
  const signature = notionSchemaSignature(names);
  if (!options.reset && schemaCache().checked.get(databaseId) === signature) return { names, managed: null };
  let managed: string[];
  try {
    let database = await retrieveDatabase(call, databaseId);
    if (isGone(database)) throw new IntegrationProviderError("target_missing", DATABASE_GONE);
    for (const properties of planNotionSchema(databaseProperties(database), names, options)) {
      database = await request<DatabaseObject>(call, { method: "PATCH", path: `/v1/databases/${databaseId}`, body: { properties } });
    }
    managed = managedNotionPropertyIds(databaseProperties(database), names, options.managed);
  } catch (error) {
    schemaCache().checked.delete(databaseId);
    throw providerError(error);
  }
  remember(databaseId, signature);
  return { names, managed };
}

function pageId(page: PageObject) {
  return normaliseNotionId(page.id);
}

async function createPage(call: NotionCall, databaseId: string, properties: Record<string, unknown>) {
  const page = await request<PageObject>(call, { method: "POST", path: "/v1/pages", body: { parent: { database_id: databaseId }, properties } });
  const id = pageId(page);
  if (!id) throw new IntegrationProviderError("transient", "Notion sent an unexpected answer; Yuyu will try again");
  return id;
}

/** Whether a stored page can still be updated in place: it exists, is not in the trash and belongs to this database. */
async function pageStillHere(call: NotionCall, databaseId: string, id: string) {
  try {
    const page = await request<PageObject>(call, { method: "GET", path: `/v1/pages/${id}` });
    return !isGone(page) && normaliseNotionId(page.parent?.database_id) === databaseId;
  } catch (error) {
    if (error instanceof NotionApiError && (error.status === 404 || error.status === 400)) return false;
    throw error;
  }
}

/**
 * Write one registration: update its page in place, or create a page when it
 * has none, its page was deleted or trashed in Notion, or it belongs to a
 * database that was replaced. A refused write is retried once after the
 * database's properties are checked again (a column renamed in Notion).
 */
async function writePage(
  call: NotionCall,
  databaseId: string,
  columns: readonly IntegrationColumn[],
  managed: ReadonlySet<string>,
  externalId: string | null,
  values: Record<string, string>,
) {
  let { names } = await alignSchema(call, databaseId, columns, { reset: false, managed });
  let existing = externalId ? normaliseNotionId(externalId) : null;
  for (let attempt = 0; ; attempt += 1) {
    if (attempt > 3) throw new IntegrationProviderError("transient", "Notion refused the change; Yuyu will try again");
    const properties = notionPageProperties(names, columns, values);
    try {
      if (!existing) return await createPage(call, databaseId, properties);
      const page = await request<PageObject>(call, { method: "PATCH", path: `/v1/pages/${existing}`, body: { properties } });
      if (normaliseNotionId(page.parent?.database_id) === databaseId) return existing;
      // A page of a database that was replaced: write a new one in this database.
      existing = null;
    } catch (error) {
      if (!(error instanceof NotionApiError)) throw error;
      if (existing && (error.status === 404 || (error.status === 400 && !(await pageStillHere(call, databaseId, existing))))) {
        existing = null;
        continue;
      }
      if (error.status === 400 && attempt === 0) {
        schemaCache().checked.delete(databaseId);
        ({ names } = await alignSchema(call, databaseId, columns, { reset: false, managed }));
        continue;
      }
      throw error;
    }
  }
}

async function archivePage(call: NotionCall, id: string) {
  try {
    await request(call, { method: "PATCH", path: `/v1/pages/${id}`, body: { archived: true } });
  } catch (error) {
    // Already deleted for good, or already in the trash (Notion refuses to edit an archived page).
    if (error instanceof NotionApiError && (error.status === 404 || error.status === 400)) return;
    throw error;
  }
}

export const notionAdapter: IntegrationAdapter = {
  provider: "NOTION",
  // Internal integration tokens need nothing from the instance, so Notion is
  // always offered; the instance's Notion app only adds OAuth.
  isConfigured: () => true,
  connectPath(organisationSlug, reconnectId) {
    const base = `/dashboard/${encodeURIComponent(organisationSlug)}/settings/integrations/notion`;
    return reconnectId ? `${base}?reconnect=${encodeURIComponent(reconnectId)}` : base;
  },
  quota: { perConnection: 150, perInstance: 1200, rowsPerRequest: 1 },

  needsRefresh(credentials, now) {
    if (!credentials.refreshToken || !credentials.expiresAt) return false;
    return Date.parse(credentials.expiresAt) - now.getTime() < 2 * 60_000;
  },

  async refreshCredentials({ credentials, signal }) {
    const app = await getNotionApp();
    if (!app || !credentials.refreshToken) throw new IntegrationProviderError("auth", "Notion's sign-in expired; connect the account again");
    try {
      const grant = await refreshNotionToken({ refreshToken: credentials.refreshToken, app, signal });
      return { accessToken: grant.accessToken, refreshToken: grant.refreshToken, expiresAt: grant.expiresAt, extra: credentials.extra };
    } catch (error) {
      if (error instanceof NotionApiError && (error.status === 400 || error.status === 401)) {
        throw new IntegrationProviderError("auth", "Notion's sign-in expired; connect the account again");
      }
      throw providerError(error);
    }
  },

  async ensureTarget(context) {
    const { targetId, title, columns } = context;
    const call = notionCall(context, 1);
    schemaCache().recreated.delete(targetId ?? "");
    if (!targetId) return createDatabase(call, title, columns);
    const id = checkedId(targetId);
    try {
      const database = await retrieveDatabase(call, id);
      if (!isGone(database)) return toTarget(database, title);
    } catch (error) {
      if (!(error instanceof NotionApiError && error.status === 404)) throw providerError(error);
    }
    // Resync after the database was deleted: start a new one in the chosen page.
    const target = await createDatabase(call, title, columns);
    schemaCache().recreated.add(target.targetId);
    return target;
  },

  async prepareTarget(context) {
    const id = checkedId(context.targetId);
    // A database created a moment ago in place of a deleted one already has
    // exactly these properties, and none of the old page ids belong to it.
    const replaced = schemaCache().recreated.delete(id);
    const { managed } = await alignSchema(notionCall(context, 1), id, context.columns, { reset: context.reset && !replaced, managed: readNotionManagedIds(context.targetState) });
    // Otherwise pages are rewritten in place on Resync, so stored page ids stay valid.
    return { externalIdsValid: !replaced, ...(managed ? { targetState: writeNotionManagedIds(managed) } : {}) };
  },

  async upsertRows(context) {
    const id = checkedId(context.targetId);
    const call = notionCall(context, context.rows.length);
    const managed = readNotionManagedIds(context.targetState);
    const written: Array<{ rowKey: string; externalId: string }> = [];
    for (const row of context.rows) {
      try {
        written.push({ rowKey: row.rowKey, externalId: await writePage(call, id, context.columns, managed, row.externalId, row.values) });
      } catch (error) {
        // Report the pages already written, so they are not created twice, with
        // the failure, so the worker still backs off, asks to reconnect or stops.
        if (written.length > 0) throw new IntegrationPartialWriteError(written, providerError(error));
        throw providerError(error);
      }
    }
    return written;
  },

  async deleteRows(context) {
    const call = notionCall(context, context.externalIds.length);
    for (const externalId of context.externalIds) {
      const id = normaliseNotionId(externalId);
      if (!id) continue;
      try {
        await archivePage(call, id);
      } catch (error) {
        throw providerError(error);
      }
    }
  },

  async revoke({ credentials, signal }) {
    // An internal integration token can only be revoked in Notion's settings:
    // say so by failing, and the screen asks the organiser to remove it there.
    if (modeOf(credentials) !== "oauth") throw new IntegrationProviderError("auth", "Internal integration tokens are revoked in Notion");
    const app = await getNotionApp();
    if (!app) throw new IntegrationProviderError("auth", "The instance's Notion app is not set up");
    await revokeNotionToken({ token: credentials.accessToken, app, signal });
  },
};
