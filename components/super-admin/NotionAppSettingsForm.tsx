"use client";

import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Callout, Card, SettingsRow } from "@/components/ui/display";
import { Field, Input, PasswordInput, ReadOnlyValue } from "@/components/ui/field";
import { removeNotionAppSettingsAction, saveNotionAppSettingsAction } from "@/app/actions/notion-app-settings";

/** Secret-free status from lib/integrations/notion/settings.ts. */
export type NotionAppSettingsInitial = {
  configured: boolean;
  clientId: string | null;
  hasSecret: boolean;
  secretUnreadable: boolean;
  /** The redirect URI to register in Notion, or null without a usable NEXT_PUBLIC_BASE_URL. */
  redirectUri: string | null;
};

type Status = { tone: "success" | "danger"; text: string } | null;

/**
 * Super admin → Settings → Notion app (docs/INTEGRATIONS.md, "Notion"). The
 * client secret is write-only: the input starts empty and is cleared after
 * saving; only the client ID is shown back.
 */
export function NotionAppSettingsForm({ initial }: { initial: NotionAppSettingsInitial }) {
  const [status, setStatus] = useState<Status>(null);
  const [pending, startTransition] = useTransition();
  const [clientId, setClientId] = useState(initial.clientId ?? "");
  const [clientSecret, setClientSecret] = useState("");

  function run(action: () => Promise<{ ok: boolean; error?: string }>, success: string) {
    startTransition(async () => {
      setStatus(null);
      const result = await action();
      setClientSecret("");
      setStatus(result.ok ? { tone: "success", text: success } : { tone: "danger", text: result.error ?? "Could not save the Notion app." });
    });
  }

  return (
    <div className="flex flex-col gap-5">
      {status ? <Callout tone={status.tone} role={status.tone === "success" ? "status" : "alert"}>{status.text}</Callout> : null}
      <Card padding="none" className="rounded-2xl px-5">
        <SettingsRow
          title="Notion app"
          description="Lets organisation owners and admins connect Notion by signing in (Settings → Integrations) instead of pasting an internal integration token. Create a public integration in Notion's integration settings, with the Read, Update and Insert content capabilities, and register the redirect URI below."
        >
          <form
            className="flex flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              run(() => saveNotionAppSettingsAction({ clientId, ...(clientSecret.trim() ? { clientSecret } : {}) }), "Notion app saved. Organisations now see Connect with Notion.");
            }}
          >
            {initial.configured ? (
              <p className="text-body-ui text-ink-secondary" data-testid="notion-app-status">
                Set up with the client <span className="font-medium text-ink">{initial.clientId}</span>.
              </p>
            ) : null}
            {initial.secretUnreadable ? <Callout tone="danger">The saved Notion client secret can&apos;t be read with this server&apos;s encryption key, so Connect with Notion is hidden. Enter it again.</Callout> : null}
            <Field label="Redirect URI" helperText="Register exactly this address in the Notion integration's OAuth settings.">
              {initial.redirectUri ? (
                <ReadOnlyValue value={<span className="font-mono text-[13px] break-all">{initial.redirectUri}</span>} />
              ) : (
                <Callout tone="warning">Set NEXT_PUBLIC_BASE_URL to this instance&apos;s public https address first; until then Connect with Notion stays hidden.</Callout>
              )}
            </Field>
            <Field label="OAuth client ID">
              <Input value={clientId} onChange={(event) => setClientId(event.target.value)} placeholder="01234567-89ab-cdef-0123-456789abcdef" autoComplete="off" spellCheck={false} />
            </Field>
            <Field label={initial.hasSecret ? "OAuth client secret (leave blank to keep the current one)" : "OAuth client secret"} helperText="Never shown again after saving.">
              <PasswordInput value={clientSecret} onChange={(event) => setClientSecret(event.target.value)} autoComplete="off" spellCheck={false} />
            </Field>
            <div className="flex flex-wrap gap-3">
              <Button type="submit" variant="primary" loading={pending}>Save Notion app</Button>
              {initial.clientId || initial.hasSecret ? (
                <Button type="button" variant="dangerQuiet" disabled={pending} onClick={() => run(() => removeNotionAppSettingsAction(), "Notion app removed. Organisations can still connect with an internal integration token.")}>
                  Remove Notion app
                </Button>
              ) : null}
            </div>
          </form>
        </SettingsRow>
      </Card>
    </div>
  );
}
