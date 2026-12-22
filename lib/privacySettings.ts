import "server-only";

import { prisma } from "@/lib/db";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import { PRIVACY_SETTINGS_SELECT, resolvePrivacyPolicy, type PrivacyPolicy } from "@/lib/privacyPolicy";

/**
 * The privacy page reads the operator's privacy settings on every view, so
 * each process keeps the resolved policy for a minute. A super-admin change
 * clears this process's copy at once; other replicas follow within a minute.
 * Kept on `globalThis` so the page and the Server Action share one copy.
 */
const TTL_MS = 60_000;
const ERROR_TTL_MS = 5_000;
const STATE_KEY = Symbol.for("yuyu.privacyPolicy");

type State = { value?: PrivacyPolicy; expiresAt: number };

function state(): State {
  const store = globalThis as typeof globalThis & { [STATE_KEY]?: State };
  store[STATE_KEY] ??= { expiresAt: 0 };
  return store[STATE_KEY]!;
}

/** The effective privacy policy. Never throws: an unreachable database keeps the last value, or the built-in policy. */
export async function getPrivacyPolicy(): Promise<PrivacyPolicy> {
  const s = state();
  if (s.value && s.expiresAt > Date.now()) return s.value;
  try {
    const row = await prisma.instanceSetting.findUnique({ where: { id: INSTANCE_SETTINGS_ID }, select: PRIVACY_SETTINGS_SELECT });
    s.value = resolvePrivacyPolicy(row);
    s.expiresAt = Date.now() + TTL_MS;
  } catch {
    s.value ??= resolvePrivacyPolicy(null);
    s.expiresAt = Date.now() + ERROR_TTL_MS;
  }
  return s.value;
}

/** Drop this process's cached policy after a super-admin change. */
export function invalidatePrivacyPolicy() {
  const s = state();
  s.value = undefined;
  s.expiresAt = 0;
}
