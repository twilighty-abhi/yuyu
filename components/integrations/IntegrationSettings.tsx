"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ExternalLink, Plug, Plus, RefreshCw } from "lucide-react";
import type { IntegrationConnectionStatus, IntegrationProvider, IntegrationSyncStatus } from "@prisma/client";
import { Button, buttonClasses } from "@/components/ui/button";
import { Callout, Chip, EmptyState } from "@/components/ui/display";
import { ConfirmDialog } from "@/components/ui/dialog";
import { useToast } from "@/components/feedback/ToastProvider";
import { useActionErrorToast } from "@/components/auth/useActionErrorToast";
import {
  createIntegrationSyncAction,
  disconnectIntegrationAction,
  removeIntegrationSyncAction,
  requestIntegrationResyncAction,
  updateIntegrationSyncColumnsAction,
} from "@/app/actions/integrations";
import { INTEGRATION_PROVIDER_LABELS, INTEGRATION_PROVIDERS } from "@/lib/integrations/providers";
import { SyncColumnsDialog, type SyncEventChoice } from "@/components/integrations/SyncColumnsDialog";

export type IntegrationSyncItem = {
  id: string;
  eventId: string;
  eventTitle: string;
  eventHref: string;
  targetLabel: string;
  targetUrl: string | null;
  columns: string[];
  columnHeaders: string[];
  status: IntegrationSyncStatus;
  resyncPending: boolean;
  pendingRows: number;
  lastSyncedLabel: string | null;
  lastError: string | null;
};

export type IntegrationConnectionItem = {
  id: string;
  provider: IntegrationProvider;
  accountLabel: string;
  scopes: string[];
  status: IntegrationConnectionStatus;
  lastError: string | null;
  connectedBy: string | null;
  connectedLabel: string;
  reconnectPath: string | null;
  syncs: IntegrationSyncItem[];
};

type DialogState =
  | { kind: "none" }
  | { kind: "add"; connection: IntegrationConnectionItem }
  | { kind: "edit"; connection: IntegrationConnectionItem; sync: IntegrationSyncItem }
  | { kind: "remove"; sync: IntegrationSyncItem; targetNoun: string }
  | { kind: "disconnect"; connection: IntegrationConnectionItem };

function syncState(sync: IntegrationSyncItem, connection: IntegrationConnectionItem, available: boolean): { label: string; tone: "success" | "warning" | "danger" | "neutral" } {
  if (connection.status === "NEEDS_RECONNECT") return { label: "Reconnect needed", tone: "danger" };
  if (sync.status === "ERROR") return { label: "Stopped", tone: "danger" };
  if (!available) return { label: "Waiting", tone: "neutral" };
  if (sync.resyncPending || sync.pendingRows > 0) return { label: "Syncing", tone: "warning" };
  return { label: "Up to date", tone: "success" };
}

export function IntegrationSettings(props: {
  organisationSlug: string;
  availableProviders: IntegrationProvider[];
  connectPaths: Partial<Record<IntegrationProvider, string>>;
  maxConnections: number;
  events: SyncEventChoice[];
  connections: IntegrationConnectionItem[];
}) {
  const router = useRouter();
  const { showToast } = useToast();
  const showActionError = useActionErrorToast();
  const [pending, startTransition] = useTransition();
  const [dialog, setDialog] = useState<DialogState>({ kind: "none" });
  const [dialogKey, setDialogKey] = useState(0);
  const [formError, setFormError] = useState<string | null>(null);
  const available = new Set(props.availableProviders);
  const atLimit = props.connections.length >= props.maxConnections;

  const open = (next: DialogState) => {
    setFormError(null);
    setDialogKey((key) => key + 1);
    setDialog(next);
  };
  const close = () => setDialog({ kind: "none" });

  const run = (work: () => Promise<{ ok: boolean; error?: string; reauthRequired?: boolean }>, success: string, options: { inForm?: boolean } = {}) => {
    startTransition(async () => {
      const result = await work();
      if (!result.ok) {
        const failure = { error: result.error ?? "Something went wrong.", reauthRequired: result.reauthRequired };
        if (options.inForm) {
          setFormError(failure.error);
          if (failure.reauthRequired) showActionError(failure);
        } else {
          showActionError(failure);
        }
        return;
      }
      close();
      showToast(success, "success");
      router.refresh();
    });
  };

  const dialogConnection = dialog.kind === "add" || dialog.kind === "edit" ? dialog.connection : null;
  const dialogLabels = dialogConnection ? INTEGRATION_PROVIDER_LABELS[dialogConnection.provider] : null;

  return (
    <div className="flex flex-col gap-8">
      <Callout tone="warning" title="Copied data leaves Yuyu">
        A sync copies the guests&apos; details you choose to another service. Yuyu deletes a removed or cancelled guest&apos;s row on the next
        sync, but Yuyu&apos;s retention settings and account deletion don&apos;t reach copies in that service: downloads, shares and version
        history there are your organisation&apos;s responsibility.
      </Callout>

      {dialogConnection && dialogLabels ? (
        <SyncColumnsDialog
          key={dialogKey}
          open
          mode={dialog.kind === "edit" ? "edit" : "create"}
          organisationSlug={props.organisationSlug}
          providerLabel={dialogLabels.label}
          targetNoun={dialogLabels.target}
          events={props.events}
          initial={dialog.kind === "edit" ? { eventId: dialog.sync.eventId, eventTitle: dialog.sync.eventTitle, columns: dialog.sync.columns } : undefined}
          pending={pending}
          error={formError}
          onClose={close}
          onSubmit={(values) => {
            setFormError(null);
            if (dialog.kind === "edit") {
              run(() => updateIntegrationSyncColumnsAction({ organisationSlug: props.organisationSlug, syncId: dialog.sync.id, columns: values.columns }), "Columns saved; the next sync rewrites everything", { inForm: true });
            } else {
              run(
                () =>
                  createIntegrationSyncAction({
                    organisationSlug: props.organisationSlug,
                    connectionId: dialogConnection.id,
                    eventId: values.eventId,
                    columns: values.columns,
                    acknowledgeOutsideRetention: values.acknowledged,
                  }),
                "Sync added; the first copy starts within a minute",
                { inForm: true },
              );
            }
          }}
        />
      ) : null}

      <ConfirmDialog
        open={dialog.kind === "remove"}
        title="Stop this sync?"
        message={dialog.kind === "remove" ? `Yuyu stops updating the ${dialog.targetNoun}. Everything already copied stays there until you delete it.` : undefined}
        confirmLabel="Stop syncing"
        loading={pending}
        onCancel={close}
        onConfirm={() => {
          if (dialog.kind === "remove") run(() => removeIntegrationSyncAction({ organisationSlug: props.organisationSlug, syncId: dialog.sync.id }), "Sync stopped");
        }}
      />
      <ConfirmDialog
        open={dialog.kind === "disconnect"}
        title="Disconnect this account?"
        message={
          dialog.kind === "disconnect"
            ? `Yuyu revokes its access at ${INTEGRATION_PROVIDER_LABELS[dialog.connection.provider].label}, deletes the stored sign-in and stops ${dialog.connection.syncs.length === 1 ? "its sync" : `all ${dialog.connection.syncs.length} of its syncs`}. What was already copied stays there.`
            : undefined
        }
        confirmLabel="Disconnect"
        loading={pending}
        onCancel={close}
        onConfirm={() => {
          if (dialog.kind !== "disconnect") return;
          const connection = dialog.connection;
          startTransition(async () => {
            const result = await disconnectIntegrationAction({ organisationSlug: props.organisationSlug, connectionId: connection.id });
            if (!result.ok) {
              showActionError(result);
              return;
            }
            close();
            showToast(
              result.data?.revoked
                ? "Disconnected; access was revoked"
                : `Disconnected. ${INTEGRATION_PROVIDER_LABELS[connection.provider].label} didn't confirm the revocation: remove Yuyu's access in your account settings there too.`,
              result.data?.revoked ? "success" : "info",
            );
            router.refresh();
          });
        }}
      />

      <section aria-labelledby="integration-services-title" className="flex flex-col gap-4">
        <div>
          <h2 id="integration-services-title" className="text-title text-ink">Services</h2>
          <p className="mt-0.5 text-body-ui text-ink-muted">{props.connections.length} of {props.maxConnections} accounts connected.</p>
        </div>
        <ul className="grid gap-3 md:grid-cols-2">
          {INTEGRATION_PROVIDERS.map((provider) => {
            const labels = INTEGRATION_PROVIDER_LABELS[provider];
            const connectPath = props.connectPaths[provider];
            return (
              <li key={provider} className="flex flex-col gap-3 rounded-lg border border-line bg-canvas p-4 sm:p-5">
                <div className="min-w-0">
                  <h3 className="text-h4 text-ink">{labels.label}</h3>
                  <p className="mt-0.5 text-body-ui text-ink-muted">{labels.description}</p>
                </div>
                {available.has(provider) && connectPath ? (
                  atLimit ? (
                    <p className="text-caption text-ink-muted">Disconnect an account to connect another.</p>
                  ) : (
                    <a href={connectPath} className={buttonClasses({ variant: "secondary", className: "self-start" })}>
                      <Plug aria-hidden className="size-4" />
                      Connect {labels.label}
                    </a>
                  )
                ) : (
                  <Chip tone="neutral" className="self-start">Not available on this server</Chip>
                )}
              </li>
            );
          })}
        </ul>
      </section>

      <section aria-labelledby="integration-connections-title" className="flex flex-col gap-4">
        <h2 id="integration-connections-title" className="text-title text-ink">Connected accounts</h2>
        {props.connections.length === 0 ? (
          <EmptyState mood="sleepy" title="No connected accounts yet">
            Connect a service above, then choose an event and the columns to copy.
          </EmptyState>
        ) : (
          <ul className="flex flex-col gap-4">
            {props.connections.map((connection) => {
              const labels = INTEGRATION_PROVIDER_LABELS[connection.provider];
              const providerAvailable = available.has(connection.provider);
              return (
                <li key={connection.id} className="flex flex-col gap-4 rounded-lg border border-line bg-canvas p-4 sm:p-5" data-testid="integration-connection">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="flex flex-wrap items-center gap-2">
                        <span className="text-h4 text-ink">{labels.label}</span>
                        <Chip size="sm" tone={connection.status === "ACTIVE" ? "success" : "danger"}>
                          {connection.status === "ACTIVE" ? "Connected" : "Reconnect needed"}
                        </Chip>
                      </p>
                      {connection.accountLabel ? <p className="mt-0.5 truncate text-body-ui text-ink-secondary">{connection.accountLabel}</p> : null}
                      <p className="mt-0.5 text-caption text-ink-muted">
                        Connected {connection.connectedBy ? `by ${connection.connectedBy} ` : ""}on {connection.connectedLabel}
                        {connection.scopes.length > 0 ? ` · Access: ${connection.scopes.join(", ")}` : ""}
                      </p>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {connection.status === "ACTIVE" ? (
                        <Button variant="primary" startIcon={<Plus />} onClick={() => open({ kind: "add", connection })} disabled={props.events.length === 0}>
                          Add sync
                        </Button>
                      ) : connection.reconnectPath ? (
                        <a href={connection.reconnectPath} className={buttonClasses({ variant: "primary" })}>
                          <Plug aria-hidden className="size-4" />
                          Connect again
                        </a>
                      ) : null}
                      <Button variant="secondary" onClick={() => open({ kind: "disconnect", connection })}>
                        Disconnect
                      </Button>
                    </div>
                  </div>
                  {connection.status === "NEEDS_RECONNECT" && connection.lastError ? <Callout tone="danger">{connection.lastError}</Callout> : null}
                  {!providerAvailable ? (
                    <Callout tone="info">{labels.label} is not available on this server right now, so its syncs are waiting. Nothing is lost.</Callout>
                  ) : null}
                  {connection.syncs.length === 0 ? (
                    <p className="text-body-ui text-ink-muted">No syncs yet. Choose <strong className="font-semibold">Add sync</strong> to copy an event&apos;s registrations.</p>
                  ) : (
                    <ul className="flex flex-col divide-y divide-line overflow-hidden rounded-md border border-line">
                      {connection.syncs.map((sync) => {
                        const state = syncState(sync, connection, providerAvailable);
                        return (
                          <li key={sync.id} data-testid="integration-sync-row" className="flex flex-col gap-2.5 px-4 py-3.5">
                            <div className="flex flex-wrap items-center gap-2">
                              <Link href={sync.eventHref} className="min-w-0 truncate text-label text-ink underline-offset-4 hover:underline">
                                {sync.eventTitle}
                              </Link>
                              <Chip size="sm" tone={state.tone}>{state.label}</Chip>
                            </div>
                            <p className="text-caption text-ink-muted">
                              {sync.targetUrl ? (
                                <a href={sync.targetUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 font-medium text-ink-secondary underline-offset-4 hover:underline">
                                  {sync.targetLabel || `Open the ${labels.target}`}
                                  <ExternalLink aria-hidden className="size-3.5" />
                                  <span className="sr-only"> (opens in a new tab)</span>
                                </a>
                              ) : (
                                <span>{sync.targetLabel || `The ${labels.target} is created on the first sync`}</span>
                              )}
                              {" · "}
                              {sync.lastSyncedLabel ? `Last synced ${sync.lastSyncedLabel}` : "Not synced yet"}
                              {sync.pendingRows > 0 ? ` · ${sync.pendingRows} ${sync.pendingRows === 1 ? "change" : "changes"} waiting` : ""}
                            </p>
                            <p className="text-caption text-ink-muted">
                              <span className="font-medium text-ink-secondary">{sync.columns.length} {sync.columns.length === 1 ? "column" : "columns"}:</span> {sync.columnHeaders.join(", ")}
                            </p>
                            {sync.lastError ? <p className="text-caption text-danger-fg" role="status">{sync.lastError}</p> : null}
                            <div className="flex flex-wrap gap-2">
                              <Button
                                size="sm"
                                variant="secondary"
                                startIcon={<RefreshCw />}
                                disabled={pending}
                                onClick={() => run(() => requestIntegrationResyncAction({ organisationSlug: props.organisationSlug, syncId: sync.id }), "Resync requested; everything is rewritten on the next sync")}
                              >
                                Resync
                              </Button>
                              <Button size="sm" variant="secondary" disabled={pending} onClick={() => open({ kind: "edit", connection, sync })}>
                                Edit columns
                              </Button>
                              <Button size="sm" variant="dangerQuiet" disabled={pending} onClick={() => open({ kind: "remove", sync, targetNoun: labels.target })}>
                                Stop syncing
                              </Button>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
