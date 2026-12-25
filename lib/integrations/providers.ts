import type { IntegrationProvider } from "@prisma/client";

/*
 * The outside services Settings → Integrations can connect to (roadmap 7.2,
 * docs/INTEGRATIONS.md). Pure and type-only on Prisma, so client components
 * may read the labels. Whether a provider can actually be used on this
 * instance is decided on the server by its adapter (lib/integrations/adapters.ts).
 */

export const INTEGRATION_PROVIDERS = ["GOOGLE_SHEETS", "NOTION"] as const satisfies readonly IntegrationProvider[];

export const INTEGRATION_PROVIDER_LABELS: Record<IntegrationProvider, { label: string; target: string; description: string }> = {
  GOOGLE_SHEETS: {
    label: "Google Sheets",
    target: "spreadsheet",
    description: "Keep a spreadsheet of an event's registrations up to date. Yuyu can only open the spreadsheets it creates or that you pick.",
  },
  NOTION: {
    label: "Notion",
    target: "Notion database",
    description: "Keep a Notion database of an event's registrations up to date, one page per registration.",
  },
};

/** Up to this many connected accounts per organisation. */
export const MAX_INTEGRATION_CONNECTIONS_PER_ORGANISATION = 10;
/** Up to this many syncs per organisation, and per event. */
export const MAX_INTEGRATION_SYNCS_PER_ORGANISATION = 50;
export const MAX_INTEGRATION_SYNCS_PER_EVENT = 3;

export function isIntegrationProvider(value: unknown): value is IntegrationProvider {
  return typeof value === "string" && (INTEGRATION_PROVIDERS as readonly string[]).includes(value);
}
