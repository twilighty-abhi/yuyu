import "server-only";

import { prisma } from "@/lib/db";
import { HOSTING_CREDIT_SELECT, resolveHostingCredit, type HostingCredit } from "@/lib/hostingCredit";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";

/**
 * The credit is read for every full page load (root layout), so each process
 * keeps it for a minute. A super-admin change clears this process's copy at
 * once; other replicas pick it up within a minute. Kept on `globalThis` so
 * the layout and the Server Action share one copy across bundles.
 */
const TTL_MS = 60_000;
const ERROR_TTL_MS = 5_000;
const STATE_KEY = Symbol.for("yuyu.hostingCredit");

type State = { value?: HostingCredit; expiresAt: number };

function state(): State {
  const store = globalThis as typeof globalThis & { [STATE_KEY]?: State };
  store[STATE_KEY] ??= { expiresAt: 0 };
  return store[STATE_KEY]!;
}

/** The effective hosting credit. Never throws: an unreachable database keeps the last value, or the default. */
export async function getHostingCredit(): Promise<HostingCredit> {
  const s = state();
  if (s.value && s.expiresAt > Date.now()) return s.value;
  try {
    const row = await prisma.instanceSetting.findUnique({ where: { id: INSTANCE_SETTINGS_ID }, select: HOSTING_CREDIT_SELECT });
    s.value = resolveHostingCredit(row);
    s.expiresAt = Date.now() + TTL_MS;
  } catch {
    // A footer credit must never take a page down; retry shortly.
    s.value ??= resolveHostingCredit(null);
    s.expiresAt = Date.now() + ERROR_TTL_MS;
  }
  return s.value;
}

/** Drop this process's cached credit after a super-admin change. */
export function invalidateHostingCredit() {
  const s = state();
  s.value = undefined;
  s.expiresAt = 0;
}
