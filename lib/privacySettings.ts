import "server-only";

import type { LegalPageContent } from "@/components/legal/LegalPage";
import { prisma } from "@/lib/db";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import { PRIVACY_PAGE_SELECT, resolvePrivacyPage, type PrivacyPageRow } from "@/lib/legalPages";
import { resolvePrivacyPolicy, type PrivacyPolicy } from "@/lib/privacyPolicy";

/**
 * The privacy page reads the operator's privacy settings on every view, so
 * each process keeps the resolved page for a minute. A super-admin change
 * clears this process's copy at once; other replicas follow within a minute.
 * Kept on `globalThis` so the page and the Server Action share one copy.
 */
const TTL_MS = 60_000;
const ERROR_TTL_MS = 5_000;
const STATE_KEY = Symbol.for("yuyu.privacyPolicy");

type Resolved = { policy: PrivacyPolicy; page: LegalPageContent };
type State = { value?: Resolved; expiresAt: number };

function state(): State {
  const store = globalThis as typeof globalThis & { [STATE_KEY]?: State };
  store[STATE_KEY] ??= { expiresAt: 0 };
  return store[STATE_KEY]!;
}

function resolve(row: PrivacyPageRow): Resolved {
  return { policy: resolvePrivacyPolicy(row), page: resolvePrivacyPage(row) };
}

/** Never throws: an unreachable database keeps the last value, or the built-in policy. */
async function load(): Promise<Resolved> {
  const s = state();
  if (s.value && s.expiresAt > Date.now()) return s.value;
  try {
    const row = await prisma.instanceSetting.findUnique({ where: { id: INSTANCE_SETTINGS_ID }, select: PRIVACY_PAGE_SELECT });
    s.value = resolve(row);
    s.expiresAt = Date.now() + TTL_MS;
  } catch {
    s.value ??= resolve(null);
    s.expiresAt = Date.now() + ERROR_TTL_MS;
  }
  return s.value;
}

/** The built-in policy with the operator's privacy settings applied (ignores a custom body). */
export async function getPrivacyPolicy(): Promise<PrivacyPolicy> {
  return (await load()).policy;
}

/** What /privacy shows: a saved custom body, or the built-in policy with the privacy settings. */
export async function getPrivacyPage(): Promise<LegalPageContent> {
  return (await load()).page;
}

/** Drop this process's cached policy after a super-admin change. */
export function invalidatePrivacyPolicy() {
  const s = state();
  s.value = undefined;
  s.expiresAt = 0;
}
