import "server-only";

import type { LegalPageContent } from "@/components/legal/LegalPage";
import { prisma } from "@/lib/db";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import { resolveTermsPage, TERMS_SETTINGS_SELECT } from "@/lib/legalPages";

/**
 * /terms reads the saved terms text on every view, so each process keeps the
 * resolved page for a minute. A super-admin change clears this process's copy
 * at once; other replicas follow within a minute. Kept on `globalThis` so the
 * page and the Server Action share one copy.
 */
const TTL_MS = 60_000;
const ERROR_TTL_MS = 5_000;
const STATE_KEY = Symbol.for("yuyu.termsPage");

type State = { value?: LegalPageContent; expiresAt: number };

function state(): State {
  const store = globalThis as typeof globalThis & { [STATE_KEY]?: State };
  store[STATE_KEY] ??= { expiresAt: 0 };
  return store[STATE_KEY]!;
}

/** What /terms shows. Never throws: an unreachable database keeps the last value, or the built-in terms. */
export async function getTermsPage(): Promise<LegalPageContent> {
  const s = state();
  if (s.value && s.expiresAt > Date.now()) return s.value;
  try {
    const row = await prisma.instanceSetting.findUnique({ where: { id: INSTANCE_SETTINGS_ID }, select: TERMS_SETTINGS_SELECT });
    s.value = resolveTermsPage(row);
    s.expiresAt = Date.now() + TTL_MS;
  } catch {
    s.value ??= resolveTermsPage(null);
    s.expiresAt = Date.now() + ERROR_TTL_MS;
  }
  return s.value;
}

/** Drop this process's cached terms after a super-admin change. */
export function invalidateTermsPage() {
  const s = state();
  s.value = undefined;
  s.expiresAt = 0;
}
