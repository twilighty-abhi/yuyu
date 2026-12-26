"use client";

import { useState, useSyncExternalStore, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Bot } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/display";
import { ConfirmDialog } from "@/components/ui/dialog";
import { useToast } from "@/components/feedback/ToastProvider";
import { formatDate, formatDayTime, formatRelativeTime, viewerTimeZone } from "@/lib/format/datetime";
import { MCP_OAUTH_PERSONAL_DATA_SCOPES, type McpOAuthScope } from "@/lib/mcp/oauth/scopes";

/*
 * A list of connected AI assistants (MCP OAuth grants, docs/MCP.md), shared
 * by Account → Connected apps and the organisation's AI assistants page.
 * Names, scopes and dates only; revoking goes through the caller's action,
 * which the server checks.
 */

export type ConnectionRow = {
  id: string;
  title: string;
  /** The organisation (account view) or the member (organisation view). */
  subtitle: string;
  scopes: McpOAuthScope[];
  connectedAt: string;
  lastUsedAt: string | null;
};

const subscribe = () => () => {};

function When({ at }: { at: string }) {
  const timeZone = useSyncExternalStore(subscribe, viewerTimeZone, () => null);
  return (
    <time dateTime={at} title={timeZone ? formatDayTime(at, timeZone) : undefined}>
      {timeZone ? formatRelativeTime(at, timeZone) : formatDate(at, "UTC")}
    </time>
  );
}

export function ConnectionList({ rows, emptyText, revokeLabel, confirmMessage, onRevoke }: {
  rows: ConnectionRow[];
  emptyText: string;
  revokeLabel: string;
  confirmMessage: string;
  onRevoke: (id: string) => Promise<{ ok: true } | { ok: false; error: string }>;
}) {
  const router = useRouter();
  const { showToast } = useToast();
  const [pending, startTransition] = useTransition();
  const [confirming, setConfirming] = useState<ConnectionRow | null>(null);

  if (rows.length === 0) {
    return (
      <p className="flex items-center gap-2 rounded-xl border border-dashed border-line px-4 py-5 text-body-ui text-ink-muted">
        <Bot aria-hidden className="size-4 shrink-0" />
        {emptyText}
      </p>
    );
  }

  const revoke = (row: ConnectionRow) => {
    startTransition(async () => {
      const result = await onRevoke(row.id);
      setConfirming(null);
      if (!result.ok) {
        showToast(result.error, "error");
        return;
      }
      showToast(`${row.title} disconnected.`, "success");
      router.refresh();
    });
  };

  return (
    <>
      <ul className="flex flex-col divide-y divide-line rounded-xl border border-line">
        {rows.map((row) => (
          <li key={row.id} className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
            <div className="min-w-0 wrap-anywhere">
              <p className="text-label text-ink">{row.title}</p>
              <p className="text-caption text-ink-muted">{row.subtitle}</p>
              <p className="mt-1 text-caption text-ink-muted">
                Connected <When at={row.connectedAt} />
                {row.lastUsedAt ? <> · last used <When at={row.lastUsedAt} /></> : <> · not used yet</>}
              </p>
              <ul className="mt-2 flex flex-wrap gap-1.5" aria-label="Scopes">
                {row.scopes.map((scope) => (
                  <li key={scope}>
                    <Chip size="sm" tone={MCP_OAUTH_PERSONAL_DATA_SCOPES.has(scope) ? "warning" : "neutral"}>
                      <span className="font-mono">{scope}</span>
                    </Chip>
                  </li>
                ))}
              </ul>
            </div>
            <Button variant="dangerQuiet" size="sm" onClick={() => setConfirming(row)} disabled={pending} aria-label={`${revokeLabel}: ${row.title}, ${row.subtitle}`}>
              {revokeLabel}
            </Button>
          </li>
        ))}
      </ul>
      <ConfirmDialog
        open={confirming !== null}
        title={confirming ? `Disconnect ${confirming.title}?` : "Disconnect?"}
        message={confirmMessage}
        confirmLabel={revokeLabel}
        loading={pending}
        onConfirm={() => confirming && revoke(confirming)}
        onCancel={() => setConfirming(null)}
      />
    </>
  );
}
