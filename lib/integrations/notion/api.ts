import "server-only";

/*
 * The one way Yuyu talks to Notion (docs/INTEGRATIONS.md, "Notion"). Every
 * request goes to https://api.notion.com with a pinned API version, never
 * follows a redirect, honours the caller's AbortSignal and reads at most
 * 2 MiB of response. A failure becomes a `NotionApiError` with the HTTP
 * status, Notion's error code and `Retry-After`: never the response body,
 * which can quote a guest's value, and never a token.
 */

export const NOTION_API_ORIGIN = "https://api.notion.com";
/** Pinned: request and response shapes below follow this version. */
export const NOTION_API_VERSION = "2022-06-28";
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

export class NotionApiError extends Error {
  override name = "NotionApiError";
  constructor(
    /** The HTTP status, or 0 when Notion could not be reached or answered with something unreadable. */
    readonly status: number,
    /** Notion's error code (`object_not_found`, `validation_error`, `rate_limited`, …), when it sent one. */
    readonly code: string | null,
    readonly retryAfterMs?: number,
  ) {
    super(`Notion answered ${status || "nothing usable"}${code ? ` (${code})` : ""}`);
  }
}

export type NotionAuth = { bearer: string } | { basic: { clientId: string; clientSecret: string } };

export type NotionRequest = {
  method: "GET" | "POST" | "PATCH";
  /** A path under /v1/, built only from checked ids. */
  path: string;
  auth: NotionAuth;
  body?: unknown;
  signal: AbortSignal;
};

function retryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

async function readBody(response: Response): Promise<string> {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new NotionApiError(0, null);
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new NotionApiError(0, null);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function notionRequest<T = Record<string, unknown>>(request: NotionRequest): Promise<T> {
  if (!/^\/v1\/[A-Za-z0-9/_-]+$/.test(request.path)) throw new Error("Invalid Notion API path.");
  const url = new URL(request.path, NOTION_API_ORIGIN);
  if (url.origin !== NOTION_API_ORIGIN) throw new Error("Invalid Notion API path.");
  const headers: Record<string, string> = { "Notion-Version": NOTION_API_VERSION, Accept: "application/json" };
  if ("bearer" in request.auth) headers.Authorization = `Bearer ${request.auth.bearer}`;
  else headers.Authorization = `Basic ${Buffer.from(`${request.auth.basic.clientId}:${request.auth.basic.clientSecret}`, "utf8").toString("base64")}`;
  if (request.body !== undefined) headers["Content-Type"] = "application/json";

  let response: Response;
  try {
    response = await fetch(url, {
      method: request.method,
      headers,
      body: request.body === undefined ? undefined : JSON.stringify(request.body),
      redirect: "error",
      cache: "no-store",
      signal: request.signal,
    });
  } catch (error) {
    // An abort (the worker's timeout or budget) keeps its own name for the worker.
    if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) throw error;
    throw new NotionApiError(0, null);
  }

  const text = await readBody(response);
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  if (!response.ok) {
    const code = parsed && typeof parsed === "object" && typeof (parsed as { code?: unknown }).code === "string" ? (parsed as { code: string }).code.slice(0, 64) : null;
    throw new NotionApiError(response.status, code, response.status === 429 ? retryAfterMs(response.headers.get("retry-after")) : undefined);
  }
  if (!parsed || typeof parsed !== "object") throw new NotionApiError(0, null);
  return parsed as T;
}
