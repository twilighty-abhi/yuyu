"use client";

import Link from "next/link";
import { useState, useTransition } from "react";
import { ShieldCheck } from "lucide-react";
import { Button, buttonClasses } from "@/components/ui/button";
import { Checkbox, Radio, RadioGroup } from "@/components/ui/choice";
import { Callout, Chip } from "@/components/ui/display";
import { Field, Input } from "@/components/ui/field";
import { approveMcpAuthorizationAction, denyMcpAuthorizationAction } from "@/app/actions/mcp-oauth";
import {
  MCP_OAUTH_BASE_SCOPE,
  MCP_OAUTH_PERSONAL_DATA_SCOPES,
  MCP_OAUTH_SCOPE_DESCRIPTIONS,
  type McpOAuthScope,
} from "@/lib/mcp/oauth/scopes";
import type { AuthorizationRequestParams } from "@/lib/core/mcpOAuth";

type ConnectableOrganisation = {
  id: string;
  name: string;
  allowedScopes: McpOAuthScope[];
  /** Labels of the tool groups the owner allows. */
  toolGroups: string[];
};

/**
 * The consent screen for an AI assistant connecting through OAuth
 * (docs/MCP.md, "Consent"). The member picks exactly one organisation
 * where MCP is on and what the assistant may read there; scopes their role
 * does not allow are shown but cannot be ticked. The server re-checks all
 * of it. On success the browser is sent to the assistant's address.
 */
export function McpConsentForm(props: {
  request: AuthorizationRequestParams;
  clientName: string;
  clientHost: string | null;
  destination: string;
  requestedScopes: McpOAuthScope[];
  organisations: ConnectableOrganisation[];
  mfaRequired: boolean;
  recentSignIn: boolean;
  reauthHref: string;
  signedInAs: string | null;
}) {
  const { organisations, requestedScopes } = props;
  const [organisationId, setOrganisationId] = useState(organisations.length === 1 ? organisations[0]!.id : "");
  const [unticked, setUnticked] = useState<Set<McpOAuthScope>>(new Set());
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [needsSignIn, setNeedsSignIn] = useState(!props.mfaRequired && !props.recentSignIn);
  const [leavingTo, setLeavingTo] = useState("");
  const [pending, startTransition] = useTransition();

  const organisation = organisations.find((candidate) => candidate.id === organisationId) ?? null;
  const allowed = new Set(organisation?.allowedScopes ?? []);
  const chosen = requestedScopes.filter((scope) => scope === MCP_OAUTH_BASE_SCOPE || (allowed.has(scope) && !unticked.has(scope)));

  const leave = (url: string) => {
    setLeavingTo(url);
    window.location.assign(url);
  };

  const allow = () => {
    setError("");
    startTransition(async () => {
      const result = await approveMcpAuthorizationAction({ request: props.request, organisationId, scopes: chosen, ...(props.mfaRequired ? { code } : {}) });
      if (!result.ok) {
        setError(result.error);
        if (result.reauthRequired) setNeedsSignIn(true);
        return;
      }
      leave(result.redirectTo);
    });
  };

  const deny = () => {
    setError("");
    startTransition(async () => {
      const result = await denyMcpAuthorizationAction(props.request);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      leave(result.redirectTo);
    });
  };

  if (leavingTo) {
    return (
      <section className="flex flex-col gap-3 rounded-2xl border border-line bg-canvas p-6 text-center shadow-raised sm:p-8" aria-live="polite">
        <h1 className="text-h2 text-ink">Returning to {props.destination}</h1>
        <p className="text-body-ui text-ink-secondary">
          If nothing happens, <a className="underline" href={leavingTo}>continue</a>. You can close this tab afterwards.
        </p>
      </section>
    );
  }

  return (
    <section aria-labelledby="mcp-consent-title" className="flex flex-col gap-6 rounded-2xl border border-line bg-canvas p-6 shadow-raised sm:p-8">
      <div className="flex flex-col gap-2">
        <ShieldCheck aria-hidden className="size-8 text-ink-secondary" />
        <h1 id="mcp-consent-title" className="text-h1 text-ink">Connect “{props.clientName}”?</h1>
        <p className="text-body-ui text-ink-secondary">
          An AI assistant wants to read your organisation&apos;s data on Yuyu as you. It can only read: it can&apos;t register people, check them in or change anything.
        </p>
        <p className="text-caption text-ink-muted">
          The assistant chose this name itself{props.clientHost ? ` and says it comes from ${props.clientHost}` : ""}. Only continue if you started connecting it just now. After you choose, you&apos;ll go to <span className="font-semibold text-ink">{props.destination}</span>.
        </p>
      </div>

      {organisations.length === 0 ? (
        <Callout tone="warning" title="No organisation to connect">
          None of your organisations lets AI assistants connect. An organisation&apos;s owner turns this on in <strong>Settings → AI assistants (MCP)</strong>.
        </Callout>
      ) : (
        <>
          <fieldset className="flex flex-col gap-3" disabled={pending}>
            <legend className="text-label text-ink">Organisation</legend>
            <p className="text-caption text-ink-muted">The assistant gets access to this one organisation only.</p>
            <RadioGroup value={organisationId} onValueChange={setOrganisationId} aria-label="Organisation">
              {organisations.map((candidate) => (
                <Radio
                  key={candidate.id}
                  value={candidate.id}
                  label={<span className="font-semibold">{candidate.name}</span>}
                  description={candidate.toolGroups.length > 0 ? `Allowed by the owner: ${candidate.toolGroups.join(", ")}` : "The owner allows no tool groups yet: only the email template guide."}
                />
              ))}
            </RadioGroup>
          </fieldset>

          <fieldset className="flex flex-col gap-3" disabled={pending || !organisation}>
            <legend className="text-label text-ink">What it may read</legend>
            <p className="text-caption text-ink-muted">
              It acts as you: it never reads more than your role allows, and if your role changes or you leave the organisation, it changes or stops too.
            </p>
            <ul className="flex flex-col gap-2.5">
              {requestedScopes.map((scope) => {
                const base = scope === MCP_OAUTH_BASE_SCOPE;
                const permitted = base || allowed.has(scope);
                const id = `mcp-scope-${scope.replace(/[^a-z]/g, "-")}`;
                return (
                  <li key={scope} className="flex items-start gap-3">
                    <Checkbox
                      id={id}
                      className="mt-0.5"
                      checked={chosen.includes(scope)}
                      disabled={base || !permitted || !organisation}
                      onCheckedChange={(checked) =>
                        setUnticked((current) => {
                          const next = new Set(current);
                          if (checked === true) next.delete(scope);
                          else next.add(scope);
                          return next;
                        })
                      }
                    />
                    <label htmlFor={id} className="min-w-0 text-body-ui text-ink">
                      <span className="font-mono text-sm">{scope}</span>
                      {MCP_OAUTH_PERSONAL_DATA_SCOPES.has(scope) ? <Chip size="sm" tone="warning" className="ml-2">Personal data</Chip> : null}
                      {organisation && !permitted ? <Chip size="sm" className="ml-2">Not with your role</Chip> : null}
                      <span className="block text-caption text-ink-muted">{MCP_OAUTH_SCOPE_DESCRIPTIONS[scope]}</span>
                    </label>
                  </li>
                );
              })}
            </ul>
          </fieldset>

          {props.mfaRequired ? (
            <Field label="Authenticator or recovery code" helperText="Your account uses two-step verification, so confirm it's you.">
              <Input
                value={code}
                onChange={(event) => setCode(event.target.value)}
                autoComplete="one-time-code"
                inputMode="text"
                maxLength={64}
                disabled={pending}
              />
            </Field>
          ) : null}
          {needsSignIn ? (
            <Callout
              tone="warning"
              title="Sign in again first"
              action={<Link href={props.reauthHref} className={buttonClasses({ variant: "secondary", size: "sm" })}>Sign in again</Link>}
            >
              For security, you need to have signed in within the last 10 minutes to connect an assistant.
            </Callout>
          ) : null}
        </>
      )}

      {error ? <Callout tone="danger" role="alert">{error}</Callout> : null}

      <div className="flex flex-wrap gap-3">
        {organisations.length > 0 ? (
          <Button
            variant="primary"
            onClick={allow}
            disabled={!organisation || needsSignIn || (props.mfaRequired && code.trim() === "")}
            loading={pending}
            loadingLabel="Connecting"
          >
            Allow
          </Button>
        ) : null}
        <Button variant="secondary" onClick={deny} disabled={pending}>
          Cancel
        </Button>
      </div>
      {props.signedInAs ? <p className="text-caption text-ink-muted">Signed in as {props.signedInAs}. You can disconnect it at any time in Account → Connected apps.</p> : null}
    </section>
  );
}
