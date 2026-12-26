"use client";

import { useState, useTransition } from "react";
import { SwitchRow } from "@/components/ui/choice";
import { Callout, Card, CardHeader } from "@/components/ui/display";
import { setGoogleSheetsSyncEnabledAction } from "@/app/actions/google-sheets-settings";

/**
 * Super admin → Settings: Google Sheets sync (docs/INTEGRATIONS.md, "Google
 * Sheets"). Off by default. Shows what the Google client needs, never a secret.
 */
export function GoogleSheetsSyncControl({ initial }: { initial: { enabled: boolean; googleClientConfigured: boolean; redirectUri: string | null } }) {
  const [enabled, setEnabled] = useState(initial.enabled);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const ready = initial.googleClientConfigured && initial.redirectUri !== null;

  return (
    <Card as="section" className="rounded-2xl" data-testid="google-sheets-sync-settings">
      <CardHeader
        title="Google Sheets sync"
        description="Let organisation owners and admins keep a Google spreadsheet of an event's registrations up to date (Settings → Integrations). Yuyu uses the Google OAuth client above and asks only for the drive.file permission, which reaches the spreadsheets Yuyu creates and nothing else in the account. Turning it off hides Connect and pauses existing syncs; nothing is deleted."
      />
      <div className="flex flex-col gap-3">
        {error ? <Callout tone="danger" role="alert">{error}</Callout> : null}
        {!initial.googleClientConfigured ? (
          <Callout tone="warning">Save a Google OAuth client ID and secret above first. Until then organisations can&apos;t connect Google Sheets.</Callout>
        ) : null}
        {initial.redirectUri === null ? (
          <Callout tone="warning">Set NEXT_PUBLIC_BASE_URL to this server&apos;s public address. Google Sheets sync needs a fixed redirect address.</Callout>
        ) : null}
        {initial.redirectUri ? (
          <div className="flex flex-col gap-1 text-caption text-ink-muted">
            <span>
              In the Google Cloud project of that client, enable the Google Sheets API (the Google Drive API too, if you want connected accounts shown by address) and add this authorised redirect URI:
            </span>
            <code className="break-all rounded-md bg-muted px-2 py-1 font-mono text-ink" data-testid="google-sheets-redirect-uri">{initial.redirectUri}</code>
          </div>
        ) : null}
        <SwitchRow
          label={enabled ? "Organisations can connect Google Sheets" : "Google Sheets sync is off"}
          checked={enabled}
          disabled={pending || (!enabled && !ready)}
          onCheckedChange={(checked) => {
            const previous = enabled;
            setEnabled(checked);
            setError(null);
            startTransition(async () => {
              // A failed request must not leave the switch showing a value that was never saved.
              const result = await setGoogleSheetsSyncEnabledAction({ enabled: checked }).catch(() => ({
                ok: false as const,
                error: "The setting could not be saved. Refresh the page and try again.",
              }));
              if (!result.ok) {
                setEnabled(previous);
                setError(result.error);
              }
            });
          }}
        />
      </div>
    </Card>
  );
}
