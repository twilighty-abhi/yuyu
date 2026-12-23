"use client";

import { useState, useTransition } from "react";
import { SwitchRow } from "@/components/ui/choice";
import { Callout, Card, CardHeader } from "@/components/ui/display";
import { setPageAnalyticsEnabled } from "@/app/actions/instance-settings";

/** Super admin → Settings: cookieless page visit counting (docs/FEATURES.md, "Page visits"). */
export function PageAnalyticsControl({ initialEnabled }: { initialEnabled: boolean }) {
  const [enabled, setEnabled] = useState(initialEnabled);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  return (
    <Card as="section" className="rounded-2xl">
      <CardHeader
        title="Page visits"
        description="Count visits to public event pages and event group pages for organisers' analytics: daily totals, the site or link that sent each visit, and sign-ups during a visit. No cookies, no stored IP addresses, and visitors with Do Not Track are skipped. Turning it off stops counting and keeps the numbers already counted. The built-in privacy policy describes it."
      />
      <div className="flex flex-col gap-3">
        {error ? <Callout tone="danger" role="alert">{error}</Callout> : null}
        <SwitchRow
          label={enabled ? "Page visits are counted" : "Page visits are not counted"}
          checked={enabled}
          disabled={pending}
          onCheckedChange={(checked) => {
            const previous = enabled;
            setEnabled(checked);
            setError(null);
            startTransition(async () => {
              // A failed request must not leave the switch showing a value that was never saved.
              const result = await setPageAnalyticsEnabled({ pageAnalyticsEnabled: checked }).catch(() => ({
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
