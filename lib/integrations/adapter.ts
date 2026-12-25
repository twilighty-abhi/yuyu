import "server-only";

import type { IntegrationProvider } from "@prisma/client";
import type { IntegrationCredentials } from "@/lib/integrations/credentials";

/*
 * The provider interface of the integrations framework (docs/INTEGRATIONS.md,
 * "Writing a provider adapter"). The framework owns everything that is the
 * same for every service: who may connect and sync, encrypted credentials,
 * which registrations changed, turn-taking between organisations, quotas,
 * retries, Resync, auditing and disconnecting. An adapter only talks to its
 * service. Google Sheets and Notion adapters ship in their own pull requests
 * (roadmap 7.2); tests use a fake (tests/helpers/fakeIntegrationAdapter.ts).
 *
 * Rules every adapter follows:
 * - Every request honours the `signal` (the worker aborts slow calls) and
 *   pins its own provider host; it never follows a URL taken from a response
 *   to a different host.
 * - Values are plain text and are written literally, never as formulas or
 *   markup (Sheets: `valueInputOption=RAW`; Notion: plain rich text).
 * - Errors are thrown as `IntegrationProviderError` with a short, UI-safe
 *   message: never a token, a response body or a guest's value.
 */

/** A column as the adapter writes it: the stable key and today's header label. */
export type IntegrationColumn = { key: string; header: string };

/** One registration's values, by column key; `externalId` is null for a row not yet written. */
export type IntegrationRowWrite = { rowKey: string; externalId: string | null; values: Record<string, string> };

export type IntegrationTarget = { targetId: string; targetLabel: string; targetUrl: string | null };

/** What every call receives. `credentials` are decrypted for this call only. */
export type IntegrationCallContext = {
  credentials: IntegrationCredentials;
  signal: AbortSignal;
};

export type IntegrationTargetContext = IntegrationCallContext & {
  targetId: string;
  columns: readonly IntegrationColumn[];
};

export type IntegrationAdapter = {
  provider: IntegrationProvider;
  /**
   * Whether the instance is set up for this provider (its OAuth client, for
   * example). A provider that is not configured is shown as "Not available on
   * this server" and its syncs wait; nothing is deleted.
   */
  isConfigured(): boolean | Promise<boolean>;
  /**
   * The same-origin path that starts connecting an account (an OAuth start
   * route or a token form), shown as **Connect**; with `reconnectId`, it
   * replaces that connection's credentials (**Connect again**). The route
   * checks `integrations.manage` and a recent sign-in itself, and saves
   * through `saveIntegrationConnection` (lib/integrations/connections.ts).
   */
  connectPath(organisationSlug: string, reconnectId?: string): string;
  /**
   * Request budgets the worker enforces across replicas, per minute:
   * `perConnection` for one connected account and `perInstance` for the
   * instance's own app (Google counts per project, for example).
   * `rowsPerRequest` is how many rows one write or delete request carries.
   */
  quota: { perConnection: number; perInstance: number; rowsPerRequest: number };
  /**
   * Whether the provider's row id is the `rowKey` itself (Google Sheets keeps
   * the key in a hidden column). The worker then sends every deleted
   * registration's key to `deleteRows`, even when no id was stored because
   * a write was cut off part-way, so no row is left behind.
   */
  externalIdIsRowKey?: boolean;
  /** Whether the access token must be refreshed before use (expired or about to). */
  needsRefresh?(credentials: IntegrationCredentials, now: Date): boolean;
  /** New credentials from the refresh token. Throw an `auth` error when the grant is gone. */
  refreshCredentials?(context: IntegrationCallContext): Promise<IntegrationCredentials>;
  /**
   * Create the target on the first pass (a new spreadsheet, for example)
   * titled after the event, or check that a chosen one is still reachable.
   */
  ensureTarget(context: IntegrationCallContext & { targetId: string | null; title: string; columns: readonly IntegrationColumn[] }): Promise<IntegrationTarget>;
  /**
   * Write the header or database properties for `columns`. With `reset`
   * (Resync), clear what was written before. Returns whether row ids
   * already stored are still valid afterwards; when not, every row is
   * written as new.
   */
  prepareTarget(context: IntegrationTargetContext & { reset: boolean }): Promise<{ externalIdsValid: boolean }>;
  /** Create or update rows; returns the provider's id for each `rowKey` written. */
  upsertRows(context: IntegrationTargetContext & { rows: readonly IntegrationRowWrite[] }): Promise<Array<{ rowKey: string; externalId: string }>>;
  /** Delete (or archive) rows by the provider's ids. Ids already gone are not an error. */
  deleteRows(context: IntegrationTargetContext & { externalIds: readonly string[] }): Promise<void>;
  /** Revoke the grant at the provider (Disconnect). Best effort: the worker deletes the credentials whatever happens. */
  revoke(context: IntegrationCallContext): Promise<void>;
};

export type IntegrationErrorKind =
  /** The provider refused the credentials: the connection needs connecting again. */
  | "auth"
  /**
   * The provider rejected the access token before its stated expiry, while
   * the refresh token may still be good: the worker renews the token on the
   * next pass, and treats a second rejection right after renewing as `auth`.
   */
  | "token_rejected"
  /** Too many requests: wait `retryAfterMs` (or a minute) before calling again for this connection. */
  | "rate_limited"
  /** The target was deleted, or access to it was removed: the sync stops until Resync. */
  | "target_missing"
  /** Anything worth retrying later (network, 5xx, timeouts). */
  | "transient";

export class IntegrationProviderError extends Error {
  override name = "IntegrationProviderError";
  constructor(
    readonly kind: IntegrationErrorKind,
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}

/** A short, UI-safe description of any failure. Never contains a response body, URL or token. */
export function describeIntegrationFailure(error: unknown): { kind: IntegrationErrorKind; message: string; retryAfterMs?: number } {
  if (error instanceof IntegrationProviderError) {
    return { kind: error.kind, message: error.message.slice(0, 200) || "The service refused the request", retryAfterMs: error.retryAfterMs };
  }
  if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) return { kind: "transient", message: "The service did not answer in time" };
  return { kind: "transient", message: "The sync failed; Yuyu will try again" };
}
