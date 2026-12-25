import "server-only";

import type { IntegrationProvider } from "@prisma/client";
import { prisma } from "@/lib/db";
import { sqlUtcTimestamp } from "@/lib/sqlTimestamp";

/*
 * Per-minute request budgets for integration providers (docs/INTEGRATIONS.md,
 * "Quotas"), shared by every replica through PostgreSQL. A request is taken
 * from the provider's instance-wide budget and the connection's own budget
 * before it is made; when either is spent the worker stops for that
 * connection until the next pass. Each budget is one row per key whose
 * window restarts at every clock minute.
 */

export function startOfMinute(at: Date) {
  return new Date(Math.floor(at.getTime() / 60_000) * 60_000);
}

export function providerQuotaKey(provider: IntegrationProvider) {
  return `provider:${provider}`;
}

export function connectionQuotaKey(connectionId: string) {
  return `connection:${connectionId}`;
}

/** Take `units` from one budget; false (nothing taken) when it would go over `limit` this minute. */
async function takeFrom(key: string, units: number, limit: number, at: Date) {
  if (units > limit) return false;
  const windowStart = sqlUtcTimestamp(startOfMinute(at));
  const rows = await prisma.$queryRaw<Array<{ used: number }>>`
    INSERT INTO "IntegrationQuotaWindow" AS q ("key", "windowStart", "used")
    VALUES (${key}, ${windowStart}, ${units})
    ON CONFLICT ("key") DO UPDATE
      SET "used" = CASE WHEN q."windowStart" = EXCLUDED."windowStart" THEN q."used" + EXCLUDED."used" ELSE EXCLUDED."used" END,
          "windowStart" = EXCLUDED."windowStart"
      WHERE q."windowStart" <> EXCLUDED."windowStart" OR q."used" + EXCLUDED."used" <= ${limit}
    RETURNING "used"`;
  return rows.length === 1;
}

/**
 * Take `units` requests for one connection of a provider. The instance-wide
 * budget is taken first; if the connection's is spent, those units stay
 * spent for the minute (a slight under-use, never an overrun).
 */
export async function takeIntegrationQuota(params: {
  provider: IntegrationProvider;
  connectionId: string;
  units: number;
  perConnection: number;
  perInstance: number;
  at?: Date;
}) {
  const units = Math.max(1, Math.ceil(params.units));
  const at = params.at ?? new Date();
  if (!(await takeFrom(providerQuotaKey(params.provider), units, params.perInstance, at))) return false;
  return takeFrom(connectionQuotaKey(params.connectionId), units, params.perConnection, at);
}
