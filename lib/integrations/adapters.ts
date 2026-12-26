import "server-only";

import type { IntegrationProvider } from "@prisma/client";
import type { IntegrationAdapter } from "@/lib/integrations/adapter";
import { INTEGRATION_PROVIDERS } from "@/lib/integrations/providers";
import { googleSheetsAdapter } from "@/lib/integrations/google/sheets";
import { notionAdapter } from "@/lib/integrations/notion/adapter";

/*
 * Which provider adapters this build ships (roadmap 7.2): Google Sheets
 * (lib/integrations/google/sheets.ts) and Notion
 * (lib/integrations/notion/adapter.ts), each available once a super admin
 * sets it up. A provider without an adapter, or whose adapter says the
 * instance is not configured, shows "Not available on this server" and no
 * connection to it can be made.
 */
const BUILT_IN_ADAPTERS: Partial<Record<IntegrationProvider, IntegrationAdapter>> = {
  GOOGLE_SHEETS: googleSheetsAdapter,
  NOTION: notionAdapter,
};

const OVERRIDES_KEY = Symbol.for("yuyu.integrations.adapterOverrides");

function overrides() {
  const g = globalThis as typeof globalThis & { [OVERRIDES_KEY]?: Map<IntegrationProvider, IntegrationAdapter> };
  g[OVERRIDES_KEY] ??= new Map();
  return g[OVERRIDES_KEY];
}

/** The adapter for a provider, or null when this build has none. */
export function integrationAdapterFor(provider: IntegrationProvider): IntegrationAdapter | null {
  return overrides().get(provider) ?? BUILT_IN_ADAPTERS[provider] ?? null;
}

/** Providers with an adapter that says the instance is configured for it. Never throws. */
export async function availableIntegrationProviders(): Promise<IntegrationProvider[]> {
  const available: IntegrationProvider[] = [];
  for (const provider of INTEGRATION_PROVIDERS) {
    const adapter = integrationAdapterFor(provider);
    if (!adapter) continue;
    try {
      if (await adapter.isConfigured()) available.push(provider);
    } catch {
      // A misconfigured provider is simply unavailable.
    }
  }
  return available;
}

/** Same-origin paths that start connecting each available provider, and reconnecting each connection. */
export async function integrationConnectPaths(organisationSlug: string, reconnectIds: ReadonlyArray<{ id: string; provider: IntegrationProvider }>) {
  const available = new Set(await availableIntegrationProviders());
  const safe = (path: string) => (path.startsWith("/") && !path.startsWith("//") ? path : null);
  const connect: Partial<Record<IntegrationProvider, string>> = {};
  for (const provider of available) {
    const path = safe(integrationAdapterFor(provider)!.connectPath(organisationSlug));
    if (path) connect[provider] = path;
  }
  const reconnect: Record<string, string> = {};
  for (const connection of reconnectIds) {
    if (!available.has(connection.provider)) continue;
    const path = safe(integrationAdapterFor(connection.provider)!.connectPath(organisationSlug, connection.id));
    if (path) reconnect[connection.id] = path;
  }
  return { connect, reconnect };
}

/**
 * Replace a provider's adapter in tests (the fake in
 * tests/helpers/fakeIntegrationAdapter.ts). Refused outside the test runner,
 * so production code can never swap an adapter at runtime.
 */
export function setIntegrationAdapterForTests(provider: IntegrationProvider, adapter: IntegrationAdapter | null) {
  if (process.env.NODE_ENV !== "test" && !process.env.VITEST) throw new Error("Integration adapters can only be replaced in tests.");
  if (adapter) overrides().set(provider, adapter);
  else overrides().delete(provider);
}
