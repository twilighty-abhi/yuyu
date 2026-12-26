import type { IntegrationProvider } from "@prisma/client";
import { IntegrationPartialWriteError, IntegrationProviderError, type IntegrationAdapter, type IntegrationColumn, type IntegrationErrorKind } from "@/lib/integrations/adapter";
import type { IntegrationCredentials } from "@/lib/integrations/credentials";

/**
 * An in-memory provider for tests of the integrations framework
 * (docs/INTEGRATIONS.md). It behaves like a spreadsheet: a target has a
 * header and rows keyed by an id it hands out. Register it with
 * `setIntegrationAdapterForTests(provider, fake.adapter)`.
 */

export type FakeTarget = { title: string; header: IntegrationColumn[]; rows: Map<string, Record<string, string>> };
export type FakeOperation = "ensureTarget" | "prepareTarget" | "upsertRows" | "deleteRows" | "revoke" | "refresh";

export type FakeIntegrationAdapter = {
  adapter: IntegrationAdapter;
  targets: Map<string, FakeTarget>;
  calls: Array<{ op: FakeOperation; accessToken: string; count?: number }>;
  revoked: string[];
  /** Make the next call of `op` (or every call, with `times: Infinity`) throw this kind of error. */
  failNext(op: FakeOperation, kind: IntegrationErrorKind, options?: { times?: number; retryAfterMs?: number; message?: string }): void;
  /** Make the next upsert write its first `written` rows, then fail with this kind (IntegrationPartialWriteError). */
  failPartwayNext(kind: IntegrationErrorKind, written: number): void;
  /** Throw an error that is not an IntegrationProviderError (a bug, a network library error). */
  crashNext(op: FakeOperation): void;
  /** Delete a target, as if its owner deleted the spreadsheet. */
  deleteTarget(targetId: string): void;
  /** The values of every row of a target, sorted by the Name column then email, for assertions. */
  rowsOf(targetId: string): Array<Record<string, string>>;
};

export function createFakeIntegrationAdapter(options: {
  provider?: IntegrationProvider;
  configured?: boolean;
  quota?: Partial<IntegrationAdapter["quota"]>;
  /** When true, prepareTarget with reset clears rows and reports old ids invalid (a spreadsheet); otherwise ids stay valid (Notion pages). */
  resetClearsRows?: boolean;
  /** Treat credentials with this access token as expired. */
  expiredAccessToken?: string;
  /** Hold every upsert until this promise resolves (concurrency tests); it gets the call's abort signal. */
  upsertGate?: (signal: AbortSignal) => Promise<void>;
} = {}): FakeIntegrationAdapter {
  const targets = new Map<string, FakeTarget>();
  const calls: FakeIntegrationAdapter["calls"] = [];
  const revoked: string[] = [];
  const failures = new Map<FakeOperation, { kind: IntegrationErrorKind | "crash"; times: number; retryAfterMs?: number; message?: string }>();
  let nextId = 1;
  let partway: { kind: IntegrationErrorKind; written: number } | null = null;

  const maybeFail = (op: FakeOperation) => {
    const failure = failures.get(op);
    if (!failure || failure.times <= 0) return;
    failure.times -= 1;
    if (failure.kind === "crash") throw new TypeError("fake crash with secret-looking text tok_should_not_leak");
    throw new IntegrationProviderError(failure.kind, failure.message ?? `Fake ${failure.kind}`, failure.retryAfterMs);
  };
  const record = (op: FakeOperation, credentials: IntegrationCredentials, count?: number) => calls.push({ op, accessToken: credentials.accessToken, ...(count === undefined ? {} : { count }) });
  const target = (targetId: string) => {
    const found = targets.get(targetId);
    if (!found) throw new IntegrationProviderError("target_missing", "The spreadsheet was deleted or Yuyu lost access to it");
    return found;
  };

  const adapter: IntegrationAdapter = {
    provider: options.provider ?? "GOOGLE_SHEETS",
    isConfigured: () => options.configured ?? true,
    connectPath: (organisationSlug, reconnectId) => `/fake-connect/${organisationSlug}${reconnectId ? `?reconnect=${reconnectId}` : ""}`,
    quota: { perConnection: 1000, perInstance: 5000, rowsPerRequest: 50, ...options.quota },
    needsRefresh: (credentials) => Boolean(options.expiredAccessToken && credentials.accessToken === options.expiredAccessToken),
    async refreshCredentials({ credentials }) {
      record("refresh", credentials);
      maybeFail("refresh");
      return { accessToken: `${credentials.accessToken}-refreshed`, refreshToken: credentials.refreshToken, expiresAt: new Date(Date.now() + 3_600_000).toISOString() };
    },
    async ensureTarget({ credentials, targetId, title, columns }) {
      record("ensureTarget", credentials);
      maybeFail("ensureTarget");
      if (targetId) {
        target(targetId);
        return { targetId, targetLabel: targets.get(targetId)!.title, targetUrl: `https://sheets.example.test/${targetId}` };
      }
      const id = `sheet-${nextId++}`;
      targets.set(id, { title, header: [...columns], rows: new Map() });
      return { targetId: id, targetLabel: title, targetUrl: `https://sheets.example.test/${id}` };
    },
    async prepareTarget({ credentials, targetId, columns, reset }) {
      record("prepareTarget", credentials);
      maybeFail("prepareTarget");
      const found = target(targetId);
      found.header = [...columns];
      if (reset && options.resetClearsRows) {
        found.rows.clear();
        return { externalIdsValid: false };
      }
      return { externalIdsValid: true };
    },
    async upsertRows({ credentials, targetId, rows, columns, signal }) {
      record("upsertRows", credentials, rows.length);
      if (options.upsertGate) await options.upsertGate(signal);
      maybeFail("upsertRows");
      const found = target(targetId);
      const failure = partway;
      partway = null;
      const written = (failure ? rows.slice(0, failure.written) : rows).map((row) => {
        const externalId = row.externalId && found.rows.has(row.externalId) ? row.externalId : `row-${nextId++}`;
        found.rows.set(externalId, Object.fromEntries(columns.map((column) => [column.key, row.values[column.key] ?? ""])));
        return { rowKey: row.rowKey, externalId };
      });
      if (failure) throw new IntegrationPartialWriteError(written, new IntegrationProviderError(failure.kind, `Fake ${failure.kind}`));
      return written;
    },
    async deleteRows({ credentials, targetId, externalIds }) {
      record("deleteRows", credentials, externalIds.length);
      maybeFail("deleteRows");
      const found = target(targetId);
      for (const id of externalIds) found.rows.delete(id);
    },
    async revoke({ credentials }) {
      record("revoke", credentials);
      maybeFail("revoke");
      revoked.push(credentials.accessToken);
    },
  };

  return {
    adapter,
    targets,
    calls,
    revoked,
    failNext(op, kind, failOptions = {}) {
      failures.set(op, { kind, times: failOptions.times ?? 1, retryAfterMs: failOptions.retryAfterMs, message: failOptions.message });
    },
    failPartwayNext(kind, written) {
      partway = { kind, written };
    },
    crashNext(op) {
      failures.set(op, { kind: "crash", times: 1 });
    },
    deleteTarget(targetId) {
      targets.delete(targetId);
    },
    rowsOf(targetId) {
      return [...(targets.get(targetId)?.rows.values() ?? [])].sort((a, b) => `${a.name ?? ""}|${a.email ?? ""}`.localeCompare(`${b.name ?? ""}|${b.email ?? ""}`));
    },
  };
}
