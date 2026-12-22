import "server-only";

import { prisma } from "@/lib/db";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import {
  INSTANCE_BRANDING_SELECT,
  instanceBrandingState,
  parseHomePath,
  resolveInstanceBranding,
  type InstanceBranding,
} from "@/lib/instanceBranding";

/**
 * Branding is read for every full page load (root layout) and every outbox
 * batch, so each process keeps it for a minute, like the hosting credit. A
 * super-admin change clears this process's copy at once; other replicas pick
 * it up within a minute. Kept on `globalThis` so the layout, Server Actions
 * and email templates share one copy across bundles.
 */
const TTL_MS = 60_000;
const ERROR_TTL_MS = 5_000;

/** The effective instance branding. Never throws: an unreachable database keeps the last value, or the default. */
export async function getInstanceBranding(): Promise<InstanceBranding> {
  const s = instanceBrandingState();
  if (s.value && s.expiresAt > Date.now()) return s.value;
  try {
    const row = await prisma.instanceSetting.findUnique({ where: { id: INSTANCE_SETTINGS_ID }, select: INSTANCE_BRANDING_SELECT });
    s.value = resolveInstanceBranding(row);
    s.expiresAt = Date.now() + TTL_MS;
  } catch {
    // Branding must never take a page or an email down; retry shortly.
    s.value ??= resolveInstanceBranding(null);
    s.expiresAt = Date.now() + ERROR_TTL_MS;
  }
  return s.value;
}

/**
 * The home page path, read fresh: `/` redirects on it, and a cached value
 * would keep redirecting on other replicas for up to a minute after a
 * super-admin clears it. One primary-key read. Never throws; on a database
 * error the marketing page is shown.
 */
export async function getInstanceHomePath(): Promise<string | null> {
  try {
    const row = await prisma.instanceSetting.findUnique({ where: { id: INSTANCE_SETTINGS_ID }, select: { instanceHomePath: true } });
    return parseHomePath(row?.instanceHomePath);
  } catch {
    return null;
  }
}

/** Drop this process's cached branding after a super-admin change. */
export function invalidateInstanceBranding() {
  const s = instanceBrandingState();
  s.value = undefined;
  s.expiresAt = 0;
}
