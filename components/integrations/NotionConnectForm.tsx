"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Callout, Card, SettingsRow } from "@/components/ui/display";
import { Field, Input, PasswordInput } from "@/components/ui/field";
import { useToast } from "@/components/feedback/ToastProvider";
import { useActionErrorToast } from "@/components/auth/useActionErrorToast";
import { connectNotionWithTokenAction, startNotionOAuthAction } from "@/app/actions/integrations-notion";

/**
 * Settings → Integrations → Connect Notion (docs/INTEGRATIONS.md, "Notion").
 * The page link says where Yuyu creates its databases; then either
 * **Connect with Notion** (the instance's Notion app, when set up) or an
 * internal integration token. The token is write-only: it is cleared after
 * every attempt and never shown again.
 */
export function NotionConnectForm(props: {
  organisationSlug: string;
  oauthAvailable: boolean;
  reconnect: { id: string; label: string } | null;
  initialError: string | null;
  backHref: string;
}) {
  const router = useRouter();
  const { showToast } = useToast();
  const showActionError = useActionErrorToast();
  const [pending, startTransition] = useTransition();
  const [pageLink, setPageLink] = useState("");
  const [token, setToken] = useState("");
  const [error, setError] = useState<string | null>(props.initialError);
  const base = { organisationSlug: props.organisationSlug, ...(pageLink.trim() ? { pageLink: pageLink.trim() } : {}), ...(props.reconnect ? { reconnectId: props.reconnect.id } : {}) };

  const fail = (result: { error: string; reauthRequired?: boolean }) => {
    setError(result.error);
    if (result.reauthRequired) showActionError(result);
  };

  const startOAuth = () => {
    startTransition(async () => {
      setError(null);
      const result = await startNotionOAuthAction(base);
      if (!result.ok) return fail(result);
      window.location.assign(result.data!.authorizeUrl);
    });
  };

  const connectToken = () => {
    startTransition(async () => {
      setError(null);
      const result = await connectNotionWithTokenAction({ ...base, token });
      setToken("");
      if (!result.ok) return fail(result);
      showToast(props.reconnect ? "Notion connected again." : "Notion connected. Add a sync to choose an event and its columns.", "success");
      router.push(props.backHref);
      router.refresh();
    });
  };

  return (
    <div className="flex flex-col gap-5">
      {error ? <Callout tone="danger" role="alert">{error}</Callout> : null}
      {props.reconnect ? (
        <Callout tone="info">
          Connecting again replaces the sign-in of <span className="font-medium">{props.reconnect.label}</span> and keeps its syncs. Leave the page link blank to keep the page it uses.
        </Callout>
      ) : null}
      <Card padding="none" className="rounded-2xl px-5">
        <SettingsRow
          title="1. Choose a Notion page"
          description="Yuyu creates a database for each synced event inside this page. Copy its link in Notion with Share → Copy link."
        >
          <Field label="Notion page link" optional={Boolean(props.reconnect)}>
            <Input
              value={pageLink}
              onChange={(event) => setPageLink(event.target.value)}
              placeholder="https://www.notion.so/Event-registrations-0123456789abcdef0123456789abcdef"
              autoComplete="off"
              spellCheck={false}
              inputMode="url"
            />
          </Field>
        </SettingsRow>
        {props.oauthAvailable ? (
          <SettingsRow
            title="2. Connect with Notion"
            description="Sign in to Notion and, in its page picker, choose the page above (or a page that contains it). Yuyu can only open the pages you choose."
          >
            <Button type="button" variant="primary" className="self-start" loading={pending} onClick={startOAuth}>
              Connect with Notion
            </Button>
          </SettingsRow>
        ) : null}
        <SettingsRow
          title={props.oauthAvailable ? "Or use an internal integration token" : "2. Paste an internal integration token"}
          description="In Notion, create an internal integration (Settings → Connections → Develop or manage integrations) with the Read, Update and Insert content capabilities, add it to the page (••• → Connections), and paste its Internal Integration Secret here."
        >
          <form
            className="flex flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              connectToken();
            }}
          >
            <Field label="Internal integration secret" helperText="Never shown again after connecting. Disconnecting deletes it from Yuyu; revoke it in Notion too.">
              <PasswordInput value={token} onChange={(event) => setToken(event.target.value)} placeholder="ntn_…" autoComplete="off" spellCheck={false} />
            </Field>
            <Button type="submit" variant={props.oauthAvailable ? "secondary" : "primary"} className="self-start" loading={pending} disabled={!token.trim()}>
              Connect with token
            </Button>
          </form>
        </SettingsRow>
      </Card>
    </div>
  );
}
