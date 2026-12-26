import "server-only";

import { IntegrationConnectionStatus, IntegrationSyncStatus, Prisma, type IntegrationProvider } from "@prisma/client";
import { prisma } from "@/lib/db";
import { recordAuditEvent } from "@/lib/audit";
import { markOrganisationsServed } from "@/lib/deliveryTurn";
import { sqlUtcTimestamp } from "@/lib/sqlTimestamp";
import {
  describeIntegrationFailure,
  INTEGRATION_TARGET_STATE_MAX,
  IntegrationPartialWriteError,
  IntegrationProviderError,
  type IntegrationAdapter,
  type IntegrationColumn,
} from "@/lib/integrations/adapter";
import { availableIntegrationProviders, integrationAdapterFor } from "@/lib/integrations/adapters";
import { groupSyncAnswers, syncColumnHeaders, syncRowValues, type SyncRegistration } from "@/lib/integrations/columns";
import {
  credentialsExpiry,
  decryptIntegrationCredentials,
  encryptIntegrationCredentials,
  IntegrationCredentialsUnreadableError,
  type IntegrationCredentials,
} from "@/lib/integrations/credentials";
import { takeIntegrationQuota } from "@/lib/integrations/quota";

/*
 * The integration sync worker (docs/INTEGRATIONS.md, "How syncing works").
 * Runs on its own one-minute timer beside the email and webhook passes
 * (lib/outboxWorker.ts) and in `POST /api/internal/outbox`. Each pass claims
 * due syncs with FOR UPDATE SKIP LOCKED under a lease (`lockedAt`), taking
 * turns between organisations (DeliveryTurn, queue "integration"), so
 * replicas never push the same sync at once and one organisation's large
 * event cannot hold back another's. Every provider request is taken from the
 * provider's and the connection's per-minute quota first (lib/integrations/quota.ts).
 *
 * Within a sync, a pass: creates the target on the first run; on Resync
 * rewrites the header and marks every registration; deletes the rows of
 * deleted registrations; then writes dirty rows in batches until nothing is
 * left, the quota is spent or the pass's time budget runs out. An adapter
 * that needs more requests than the worker took for a call takes them
 * itself (`takeQuota`), and one that fails part-way reports the rows it
 * wrote (`IntegrationPartialWriteError`), which are saved before the
 * failure is handled by its kind.
 */

export const INTEGRATION_PASS_BUDGET_MS = 40_000;
export const INTEGRATION_CALL_TIMEOUT_MS = 20_000;
/** After this many failed passes in a row a sync stops (status ERROR) until Resync. */
export const INTEGRATION_MAX_CONSECUTIVE_FAILURES = 10;
/** Most rows one sync writes or deletes in one pass, so others get their turn. */
export const INTEGRATION_ROWS_PER_SYNC_PASS = 1000;
const CLAIM_LIMIT = 10;
const CONCURRENCY = 3;
const STALE_LEASE_MS = 5 * 60_000;
const REFRESH_LEASE_MS = 60_000;
/** Most rows one write request carries, whatever the adapter allows. */
const MAX_ROWS_PER_BATCH = 100;
/**
 * A sync is not started, and no target or token work begins, with less than
 * this left of the pass's budget; every provider call is also cut off at the
 * budget, so a pass ends close to it.
 */
const MIN_SYNC_TIME_MS = 5_000;
/** A provider with no adapter or configuration is looked at again after this long. */
const UNAVAILABLE_RETRY_MS = 15 * 60_000;

/** Wait after failed pass n (1-based): 1, 2, 5, 10, 30, 60 minutes, then hourly. */
export const INTEGRATION_RETRY_DELAYS_MS = [60_000, 2 * 60_000, 5 * 60_000, 10 * 60_000, 30 * 60_000, 60 * 60_000] as const;

export function integrationRetryDelayMs(failures: number) {
  const index = Math.min(Math.max(failures, 1), INTEGRATION_RETRY_DELAYS_MS.length) - 1;
  return INTEGRATION_RETRY_DELAYS_MS[index]!;
}

type ClaimedSync = { id: string; organisationId: string; lockedAt: Date };

async function claimSyncs(limit: number, providers: readonly IntegrationProvider[], now: Date) {
  if (providers.length === 0) return [];
  const dueBy = sqlUtcTimestamp(new Date(now.getTime() + 1));
  const staleBefore = sqlUtcTimestamp(new Date(now.getTime() - STALE_LEASE_MS));
  const nowSql = sqlUtcTimestamp(now);
  // Each organisation's first due sync, then each one's second, and so on;
  // within a turn the organisation served least recently goes first. The
  // picked rows are a MATERIALIZED CTE so the locking subquery runs once
  // (see lib/webhooks/delivery.ts for why).
  return prisma.$queryRaw<ClaimedSync[]>`
    WITH "due" AS (
      SELECT s."id", s."nextAttemptAt", t."lastServedAt",
        ROW_NUMBER() OVER (PARTITION BY s."organisationId" ORDER BY s."nextAttemptAt", s."id") AS "turn"
      FROM "IntegrationSync" AS s
      JOIN "IntegrationConnection" AS c ON c."id" = s."connectionId"
      LEFT JOIN "DeliveryTurn" AS t ON t."queue" = 'integration' AND t."organisationId" = s."organisationId"
      WHERE s."status" = 'ACTIVE'
        AND s."nextAttemptAt" <= ${dueBy}
        AND (s."lockedAt" IS NULL OR s."lockedAt" < ${staleBefore})
        AND c."status" = 'ACTIVE'
        AND (c."backoffUntil" IS NULL OR c."backoffUntil" <= ${nowSql})
        AND c."provider"::text = ANY(${[...providers]}::text[])
        AND (
          s."resyncRequestedAt" IS NOT NULL
          OR s."targetId" IS NULL
          OR EXISTS (SELECT 1 FROM "IntegrationSyncRow" AS r WHERE r."syncId" = s."id" AND r."dirty" = true)
          OR EXISTS (SELECT 1 FROM "IntegrationSyncRow" AS r WHERE r."syncId" = s."id" AND r."rsvpId" IS NULL)
        )
    ), "picked" AS MATERIALIZED (
      SELECT s."id" FROM "IntegrationSync" AS s
      JOIN "due" ON "due"."id" = s."id"
      ORDER BY "due"."turn", "due"."lastServedAt" ASC NULLS FIRST, "due"."nextAttemptAt", s."id"
      LIMIT ${limit}
      FOR UPDATE OF s SKIP LOCKED
    )
    UPDATE "IntegrationSync" AS u
    SET "lockedAt" = ${nowSql}
    FROM "picked"
    WHERE u."id" = "picked"."id"
    RETURNING u."id", u."organisationId", u."lockedAt"`;
}

function leaseWhere(claim: ClaimedSync) {
  return { id: claim.id, lockedAt: claim.lockedAt };
}

/** Thrown inside a pass to stop this sync until the next pass without counting a failure. */
class PassStop extends Error {
  constructor(readonly reason: "quota" | "busy" | "budget") {
    super(reason);
  }
}

export type SyncPassOutcome = { id: string; result: "synced" | "partial" | "failed" | "skipped"; written: number; deleted: number };

const registrationSelect = {
  id: true,
  status: true,
  isCrew: true,
  createdAt: true,
  checkedInAt: true,
  guestName: true,
  guestEmail: true,
  user: { select: { name: true, email: true } },
  team: { select: { name: true, leaderRsvpId: true } },
  // Stable order, so a multiple-choice answer (one row per choice) reads the same on every pass.
  answers: { select: { fieldId: true, valueText: true, valueBool: true, valueNumber: true, valueDate: true }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] },
} as const satisfies Prisma.RSVPSelect;

type LoadedRegistration = Prisma.RSVPGetPayload<{ select: typeof registrationSelect }>;

function toSyncRegistration(rsvp: LoadedRegistration): SyncRegistration {
  return {
    id: rsvp.id,
    status: rsvp.status,
    isCrew: rsvp.isCrew,
    createdAt: rsvp.createdAt,
    checkedInAt: rsvp.checkedInAt,
    name: rsvp.user?.name ?? rsvp.guestName ?? "",
    email: rsvp.user?.email ?? rsvp.guestEmail ?? "",
    team: rsvp.team,
    answers: groupSyncAnswers(rsvp.answers),
  };
}

async function loadSync(id: string) {
  return prisma.integrationSync.findUnique({
    where: { id },
    select: {
      id: true,
      organisationId: true,
      eventId: true,
      targetId: true,
      targetState: true,
      columns: true,
      resyncRequestedAt: true,
      consecutiveFailures: true,
      connection: { select: { id: true, provider: true, status: true, credentialsEncrypted: true } },
      event: {
        select: {
          title: true,
          timezone: true,
          registrationMode: true,
          registrationForm: { select: { fields: { select: { id: true, label: true }, orderBy: { sortOrder: "asc" } } } },
        },
      },
    },
  });
}

type LoadedSync = NonNullable<Awaited<ReturnType<typeof loadSync>>>;

/** Mark a connection as needing to be connected again (credentials refused or unreadable). */
async function markNeedsReconnect(connection: { id: string }, organisationId: string, message: string) {
  const updated = await prisma.integrationConnection.updateMany({
    where: { id: connection.id, status: IntegrationConnectionStatus.ACTIVE },
    data: { status: IntegrationConnectionStatus.NEEDS_RECONNECT, lastError: message.slice(0, 300), refreshingUntil: null },
  });
  if (updated.count === 1) {
    await recordAuditEvent({
      action: "INTEGRATION_CONNECTION_NEEDS_RECONNECT",
      organisationId,
      targetType: "IntegrationConnection",
      targetId: connection.id,
      metadata: { reason: message.slice(0, 200) },
    }).catch(() => undefined);
  }
}

/**
 * Refresh the access token under a short lease on the connection, so replicas
 * do not refresh at once. `refreshed` says whether this call renewed it.
 */
async function freshCredentials(
  adapter: IntegrationAdapter,
  sync: LoadedSync,
  credentials: IntegrationCredentials,
  take: (units: number) => Promise<void>,
  signal: () => AbortSignal,
): Promise<{ credentials: IntegrationCredentials; refreshed: boolean }> {
  const now = new Date();
  if (!adapter.needsRefresh?.(credentials, now) || !adapter.refreshCredentials) return { credentials, refreshed: false };
  const lease = await prisma.integrationConnection.updateMany({
    where: { id: sync.connection.id, OR: [{ refreshingUntil: null }, { refreshingUntil: { lt: now } }] },
    data: { refreshingUntil: new Date(now.getTime() + REFRESH_LEASE_MS) },
  });
  if (lease.count !== 1) throw new PassStop("busy");
  try {
    // Another worker may have refreshed just before this lease was taken.
    const current = await prisma.integrationConnection.findUnique({ where: { id: sync.connection.id }, select: { credentialsEncrypted: true } });
    if (!current) throw new PassStop("busy");
    let latest = decryptIntegrationCredentials(sync.organisationId, current.credentialsEncrypted);
    let refreshed = false;
    if (adapter.needsRefresh(latest, new Date())) {
      await take(1);
      latest = await adapter.refreshCredentials({ credentials: latest, signal: signal() });
      await prisma.integrationConnection.update({
        where: { id: sync.connection.id },
        data: { credentialsEncrypted: encryptIntegrationCredentials(sync.organisationId, latest), credentialsExpireAt: credentialsExpiry(latest) },
      });
      refreshed = true;
    }
    return { credentials: latest, refreshed };
  } finally {
    await prisma.integrationConnection.updateMany({ where: { id: sync.connection.id }, data: { refreshingUntil: null } }).catch(() => undefined);
  }
}

/**
 * The provider rejected `rejected`'s access token early: store it as expired,
 * so the next pass renews it from the refresh token. Skipped when another
 * worker has already replaced the stored credentials.
 */
async function expireAccessToken(sync: LoadedSync, rejected: IntegrationCredentials) {
  const current = await prisma.integrationConnection.findUnique({ where: { id: sync.connection.id }, select: { credentialsEncrypted: true } });
  if (!current) return;
  const stored = decryptIntegrationCredentials(sync.organisationId, current.credentialsEncrypted);
  if (stored.accessToken !== rejected.accessToken) return;
  const expired = new Date(0);
  await prisma.integrationConnection.updateMany({
    where: { id: sync.connection.id, credentialsEncrypted: current.credentialsEncrypted },
    data: { credentialsEncrypted: encryptIntegrationCredentials(sync.organisationId, { ...stored, expiresAt: expired.toISOString() }), credentialsExpireAt: expired },
  });
}

/** Every registration of the event gets a dirty row; with `keepExternalIds` false, stored row ids are forgotten. */
async function markWholeEvent(syncId: string, eventId: string, keepExternalIds: boolean) {
  await prisma.$executeRaw`
    INSERT INTO "IntegrationSyncRow" ("id", "syncId", "rsvpId", "dirty", "version")
    SELECT 'isr' || replace(gen_random_uuid()::text, '-', ''), ${syncId}, r."id", true, 1
    FROM "RSVP" AS r
    WHERE r."eventId" = ${eventId}
    ORDER BY r."id"
    ON CONFLICT ("syncId", "rsvpId") DO UPDATE
      SET "dirty" = true,
          "version" = "IntegrationSyncRow"."version" + 1,
          "externalId" = CASE WHEN ${keepExternalIds} THEN "IntegrationSyncRow"."externalId" ELSE NULL END`;
}

async function processSync(claim: ClaimedSync, deadline: number): Promise<SyncPassOutcome> {
  const outcome: SyncPassOutcome = { id: claim.id, result: "synced", written: 0, deleted: 0 };
  const sync = await loadSync(claim.id);
  if (!sync) return { ...outcome, result: "skipped" };
  const release = (data: Prisma.IntegrationSyncUpdateManyMutationInput) =>
    prisma.integrationSync.updateMany({ where: leaseWhere(claim), data: { ...data, lockedAt: null } });

  const adapter = integrationAdapterFor(sync.connection.provider);
  if (!adapter || sync.connection.status !== IntegrationConnectionStatus.ACTIVE) {
    await release({ nextAttemptAt: new Date(Date.now() + UNAVAILABLE_RETRY_MS) });
    return { ...outcome, result: "skipped" };
  }
  const remaining = () => deadline - Date.now();
  if (remaining() < MIN_SYNC_TIME_MS) {
    // The pass is nearly over: leave this sync for the next one.
    await release({ nextAttemptAt: new Date() });
    return { ...outcome, result: "skipped" };
  }

  let credentials: IntegrationCredentials;
  try {
    credentials = decryptIntegrationCredentials(sync.organisationId, sync.connection.credentialsEncrypted);
  } catch (error) {
    if (!(error instanceof IntegrationCredentialsUnreadableError)) throw error;
    await markNeedsReconnect(sync.connection, sync.organisationId, "Yuyu can no longer read this connection's sign-in; connect again");
    await release({});
    return { ...outcome, result: "skipped" };
  }

  const rowsPerRequest = Math.max(1, Math.floor(adapter.quota.rowsPerRequest));
  const take = async (units: number) => {
    const ok = await takeIntegrationQuota({
      provider: sync.connection.provider,
      connectionId: sync.connection.id,
      units,
      perConnection: adapter.quota.perConnection,
      perInstance: adapter.quota.perInstance,
    });
    if (!ok) throw new PassStop("quota");
  };
  /**
   * Take quota for `rows` rows; when the minute cannot hold them all, settle
   * for one request's worth. Returns how many rows may be sent now.
   */
  const takeRows = async (rows: number) => {
    const units = Math.ceil(rows / rowsPerRequest);
    if (units > 1) {
      const ok = await takeIntegrationQuota({
        provider: sync.connection.provider,
        connectionId: sync.connection.id,
        units,
        perConnection: adapter.quota.perConnection,
        perInstance: adapter.quota.perInstance,
      });
      if (ok) return rows;
    }
    await take(1);
    return Math.min(rows, rowsPerRequest);
  };
  // Each call gets its own timeout, never past the pass's budget.
  const signal = () => AbortSignal.timeout(Math.max(1, Math.min(INTEGRATION_CALL_TIMEOUT_MS, remaining())));
  const ensureTime = () => {
    if (remaining() < MIN_SYNC_TIME_MS) throw new PassStop("budget");
  };
  const eventShape = { registrationMode: sync.event.registrationMode, fields: sync.event.registrationForm?.fields ?? [] };
  const headers = syncColumnHeaders(sync.columns, eventShape);
  const columns: IntegrationColumn[] = sync.columns.map((key, index) => ({ key, header: headers[index]! }));
  const batchSize = Math.max(1, Math.min(MAX_ROWS_PER_BATCH, rowsPerRequest * 10));
  const timeLeft = () => remaining() >= 1_000;
  let refreshedThisPass = false;
  // What the adapter keeps about its target between passes; saved whenever it returns a new value.
  let targetState = sync.targetState;
  const keepTargetState = (value: string | null | undefined) => {
    if (value === undefined) return {};
    targetState = value !== null && value.length <= INTEGRATION_TARGET_STATE_MAX ? value : null;
    return { targetState };
  };

  try {
    const fresh = await freshCredentials(adapter, sync, credentials, take, signal);
    credentials = fresh.credentials;
    refreshedThisPass = fresh.refreshed;

    // First pass, or Resync: make sure the target exists and the header is right.
    let targetId = sync.targetId;
    if (!targetId || sync.resyncRequestedAt) {
      ensureTime();
      await take(1);
      const target = await adapter.ensureTarget({ credentials, signal: signal(), takeQuota: take, targetId, title: `${sync.event.title} registrations`.slice(0, 200), columns });
      targetId = target.targetId;
      await prisma.integrationSync.updateMany({
        where: leaseWhere(claim),
        data: {
          targetId: target.targetId.slice(0, 512),
          targetLabel: target.targetLabel.slice(0, 200),
          targetUrl: target.targetUrl?.slice(0, 2048) ?? null,
          ...keepTargetState(target.targetState),
        },
      });
    }
    const context = () => ({ credentials, signal: signal(), takeQuota: take, targetId, columns, targetState });
    if (sync.resyncRequestedAt || !sync.targetId) {
      ensureTime();
      await take(1);
      const prepared = await adapter.prepareTarget({ ...context(), reset: Boolean(sync.resyncRequestedAt && sync.targetId) });
      const { externalIdsValid } = prepared;
      const stateChange = keepTargetState(prepared.targetState);
      if ("targetState" in stateChange) await prisma.integrationSync.updateMany({ where: leaseWhere(claim), data: stateChange });
      await markWholeEvent(sync.id, sync.eventId, externalIdsValid);
      // Rows of deleted registrations were cleared with the rest when ids are no longer valid.
      if (!externalIdsValid) await prisma.integrationSyncRow.deleteMany({ where: { syncId: sync.id, rsvpId: null } });
      if (sync.resyncRequestedAt) {
        await prisma.integrationSync.updateMany({ where: { id: sync.id, resyncRequestedAt: sync.resyncRequestedAt }, data: { resyncRequestedAt: null } });
      }
    }

    // Deleted registrations: delete their outside rows, then forget them.
    while (timeLeft() && outcome.deleted + outcome.written < INTEGRATION_ROWS_PER_SYNC_PASS) {
      const gone = await prisma.integrationSyncRow.findMany({ where: { syncId: sync.id, rsvpId: null }, select: { id: true, externalId: true }, orderBy: { id: "asc" }, take: batchSize });
      if (gone.length === 0) break;
      // When the row key is the provider's id, every gone row is sent: a write
      // cut off part-way may have landed without its id being stored.
      const externalIdOf = (row: { id: string; externalId: string | null }) => (adapter.externalIdIsRowKey ? row.id : row.externalId);
      const withExternal = gone.filter((row) => externalIdOf(row));
      let batch = gone;
      if (withExternal.length > 0) {
        const allowed = await takeRows(withExternal.length);
        const sending = withExternal.slice(0, allowed);
        await adapter.deleteRows({ ...context(), externalIds: sending.map((row) => externalIdOf(row)!) });
        // Rows never written outside go with the first batch; the rest wait for quota.
        batch = [...gone.filter((row) => !externalIdOf(row)), ...sending];
      }
      await prisma.integrationSyncRow.deleteMany({ where: { id: { in: batch.map((row) => row.id) }, rsvpId: null } });
      outcome.deleted += batch.length;
    }

    // Changed registrations: write them.
    while (timeLeft() && outcome.deleted + outcome.written < INTEGRATION_ROWS_PER_SYNC_PASS) {
      const dirty = await prisma.integrationSyncRow.findMany({
        where: { syncId: sync.id, dirty: true, rsvpId: { not: null } },
        select: { id: true, rsvpId: true, externalId: true, version: true },
        orderBy: { id: "asc" },
        take: batchSize,
      });
      if (dirty.length === 0) break;
      const rsvps = await prisma.rSVP.findMany({ where: { id: { in: dirty.map((row) => row.rsvpId!) }, eventId: sync.eventId }, select: registrationSelect });
      const byId = new Map(rsvps.map((rsvp) => [rsvp.id, toSyncRegistration(rsvp)]));
      // A registration deleted since it was read has its rsvpId cleared by the database; leave it for the delete step.
      const ready = dirty.flatMap((row) => {
        const registration = byId.get(row.rsvpId!);
        return registration ? [{ rowKey: row.id, externalId: row.externalId, values: syncRowValues(sync.columns, registration, sync.event.timezone) }] : [];
      });
      if (ready.length === 0) {
        // Every row in the batch lost its registration this instant; the next pass deletes them.
        break;
      }
      const writes = ready.slice(0, await takeRows(ready.length));
      let written: Array<{ rowKey: string; externalId: string }>;
      let failure: { error: unknown } | null = null;
      try {
        written = await adapter.upsertRows({ ...context(), rows: writes });
      } catch (error) {
        if (!(error instanceof IntegrationPartialWriteError)) throw error;
        // Keep the rows already written, then handle the failure by its kind.
        written = error.written;
        failure = { error: error.failure };
      }
      const versions = new Map(dirty.map((row) => [row.id, row.version]));
      const results = written.filter((result) => versions.has(result.rowKey) && typeof result.externalId === "string" && result.externalId.length > 0 && result.externalId.length <= 512);
      if (results.length > 0) {
        const now = sqlUtcTimestamp(new Date());
        // `dirty` is cleared only when the row did not change while it was being written.
        await prisma.$executeRaw`
          UPDATE "IntegrationSyncRow" AS r
          SET "externalId" = v."externalId",
              "syncedAt" = ${now},
              "dirty" = CASE WHEN r."version" = v."version" THEN false ELSE r."dirty" END
          FROM unnest(${results.map((result) => result.rowKey)}::text[], ${results.map((result) => result.externalId)}::text[], ${results.map((result) => versions.get(result.rowKey)!)}::int[])
            AS v("id", "externalId", "version")
          WHERE r."id" = v."id"`;
      }
      outcome.written += results.length;
      if (failure) throw failure.error;
      if (results.length < writes.length) {
        // The adapter skipped rows it was given: stop here rather than loop on them.
        throw new IntegrationProviderError("transient", "Some rows were not written; Yuyu will try again");
      }
    }

    const remaining = await prisma.integrationSyncRow.count({ where: { syncId: sync.id, OR: [{ dirty: true }, { rsvpId: null }] } });
    await release({ lastSyncedAt: new Date(), lastError: null, consecutiveFailures: 0, nextAttemptAt: new Date() });
    return { ...outcome, result: remaining > 0 ? "partial" : "synced" };
  } catch (error) {
    // A call cut off because the pass's budget ran out is not the provider's failure.
    const budgetCut = error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError") && remaining() <= 50;
    if (error instanceof PassStop || budgetCut) {
      // Quota spent, a refresh in progress elsewhere or the budget used up: progress so far is kept, try again next pass.
      await release({ nextAttemptAt: new Date(), ...(outcome.written + outcome.deleted > 0 ? { lastSyncedAt: new Date(), lastError: null, consecutiveFailures: 0 } : {}) });
      return { ...outcome, result: outcome.written + outcome.deleted > 0 ? "partial" : "skipped" };
    }
    if (error instanceof IntegrationCredentialsUnreadableError) {
      await markNeedsReconnect(sync.connection, sync.organisationId, "Yuyu can no longer read this connection's sign-in; connect again");
      await release({});
      return { ...outcome, result: "failed" };
    }
    const failure = describeIntegrationFailure(error);
    const now = new Date();
    // Rows written or deleted before the failure: the sync is not stuck, so the failure streak starts again.
    const progressed = outcome.written + outcome.deleted > 0;
    if (failure.kind === "token_rejected") {
      // An access token rejected before its stated expiry is renewed on the
      // next pass; rejected again right after renewing, the grant is gone.
      const renewable = Boolean(adapter.refreshCredentials && adapter.needsRefresh?.({ ...credentials, expiresAt: new Date(0).toISOString() }, now));
      if (!refreshedThisPass && renewable) {
        try {
          await expireAccessToken(sync, credentials);
        } catch (expireError) {
          if (!(expireError instanceof IntegrationCredentialsUnreadableError)) throw expireError;
        }
        await release({ nextAttemptAt: now, ...(progressed ? { lastSyncedAt: now, lastError: null, consecutiveFailures: 0 } : {}) });
        return { ...outcome, result: progressed ? "partial" : "skipped" };
      }
      failure.kind = "auth";
    }
    switch (failure.kind) {
      case "auth":
        await markNeedsReconnect(sync.connection, sync.organisationId, failure.message);
        await release({ lastError: "The connection needs to be connected again" });
        break;
      case "rate_limited": {
        const wait = Math.min(Math.max(failure.retryAfterMs ?? 60_000, 1_000), 60 * 60_000);
        await prisma.integrationConnection.updateMany({ where: { id: sync.connection.id }, data: { backoffUntil: new Date(now.getTime() + wait) } });
        await release({ nextAttemptAt: new Date(now.getTime() + wait), ...(progressed ? { lastSyncedAt: now, lastError: null, consecutiveFailures: 0 } : {}) });
        break;
      }
      case "target_missing": {
        const stopped = await release({ status: IntegrationSyncStatus.ERROR, lastError: failure.message });
        if (stopped.count === 1) await auditStopped(sync, failure.message);
        break;
      }
      case "transient": {
        const failures = progressed ? 1 : sync.consecutiveFailures + 1;
        const stop = failures >= INTEGRATION_MAX_CONSECUTIVE_FAILURES;
        const updated = await release({
          consecutiveFailures: failures,
          lastError: failure.message,
          nextAttemptAt: new Date(now.getTime() + integrationRetryDelayMs(failures)),
          ...(stop ? { status: IntegrationSyncStatus.ERROR } : {}),
        });
        if (stop && updated.count === 1) await auditStopped(sync, failure.message);
        break;
      }
    }
    return { ...outcome, result: "failed" };
  }
}

async function auditStopped(sync: LoadedSync, reason: string) {
  await recordAuditEvent({
    action: "INTEGRATION_SYNC_STOPPED",
    organisationId: sync.organisationId,
    targetType: "IntegrationSync",
    targetId: sync.id,
    metadata: { provider: sync.connection.provider, reason: reason.slice(0, 200) },
  }).catch(() => undefined);
}

async function runWithConcurrency<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>) {
  const results: R[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) results.push(await work(items[next++]!));
    }),
  );
  return results;
}

export type IntegrationPassResult = { synced: number; failed: number; written: number; deleted: number };

/** One worker pass over due syncs. Never throws for an individual sync. */
export async function runIntegrationSyncBatch(options: { budgetMs?: number; limit?: number } = {}): Promise<IntegrationPassResult> {
  const deadline = Date.now() + (options.budgetMs ?? INTEGRATION_PASS_BUDGET_MS);
  const providers = await availableIntegrationProviders();
  const claims = await claimSyncs(Math.min(Math.max(options.limit ?? CLAIM_LIMIT, 1), 50), providers, new Date());
  if (claims.length === 0) return { synced: 0, failed: 0, written: 0, deleted: 0 };
  await markOrganisationsServed("integration", claims.map((claim) => claim.organisationId));
  const outcomes = await runWithConcurrency(claims, CONCURRENCY, (claim) =>
    processSync(claim, deadline).catch(async (): Promise<SyncPassOutcome> => {
      // Unexpected (database) failure: hand the lease back for a later pass.
      await prisma.integrationSync
        .updateMany({ where: leaseWhere(claim), data: { lockedAt: null, nextAttemptAt: new Date(Date.now() + 60_000) } })
        .catch(() => undefined);
      return { id: claim.id, result: "failed", written: 0, deleted: 0 };
    }),
  );
  return {
    synced: outcomes.filter((outcome) => outcome.result === "synced" || outcome.result === "partial").length,
    failed: outcomes.filter((outcome) => outcome.result === "failed").length,
    written: outcomes.reduce((sum, outcome) => sum + outcome.written, 0),
    deleted: outcomes.reduce((sum, outcome) => sum + outcome.deleted, 0),
  };
}
