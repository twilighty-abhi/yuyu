"use client";

import Link from "next/link";
import { Copy, KeyRound } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/display";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { useToast } from "@/components/feedback/ToastProvider";

const sectionCard = "rounded-2xl border border-line bg-canvas p-5 sm:p-6";
const CREDENTIAL = "<your-credential>";

async function copyToClipboard(value: string) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(value);
    return;
  }
  const textarea = document.createElement("textarea");
  textarea.value = value;
  textarea.style.position = "fixed";
  textarea.style.left = "-9999px";
  document.body.appendChild(textarea);
  textarea.select();
  document.execCommand("copy");
  document.body.removeChild(textarea);
}

function CodeBlock({ label, value }: { label: string; value: string }) {
  const { showToast } = useToast();
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2">
        <p className="text-label text-ink">{label}</p>
        <Button size="sm" variant="quiet" startIcon={<Copy />} onClick={() => void copyToClipboard(value).then(() => showToast(`${label} copied`, "success"))}>
          Copy
        </Button>
      </div>
      <pre className="m-0 overflow-x-auto whitespace-pre rounded-md bg-inverse px-4 py-3 font-mono text-xs leading-relaxed text-on-inverse">{value}</pre>
    </div>
  );
}

/**
 * Organisation settings → AI assistants (MCP): the server address, setup
 * steps for common clients and recent use (counts only). The credential is
 * never shown here: it is created on the API access page and shown once.
 */
export function McpSetupGuide({ organisationSlug, serverUrl, enabled, connectableClients, usage }: {
  organisationSlug: string;
  serverUrl: string;
  enabled: boolean;
  connectableClients: number;
  usage: { last7Days: number; last30Days: number; byTool: Array<{ tool: string; calls: number }> };
}) {
  const claudeCode = `claude mcp add --transport http yuyu ${serverUrl} \\\n  --header "Authorization: Bearer ${CREDENTIAL}"`;
  const server = { type: "http", url: serverUrl, headers: { Authorization: `Bearer ${CREDENTIAL}` } };
  // Cursor and most JSON-configured clients use `mcpServers`; VS Code's mcp.json uses `servers`.
  const jsonConfig = JSON.stringify({ mcpServers: { yuyu: server } }, null, 2);
  const vsCodeConfig = JSON.stringify({ servers: { yuyu: server } }, null, 2);

  return (
    <>
      <section aria-labelledby="mcp-connect-title" className={`${sectionCard} flex flex-col gap-5`}>
        <div className="min-w-0">
          <h2 id="mcp-connect-title" className="text-h4 text-ink">Connect an assistant</h2>
          <p className="mt-0.5 text-body-ui text-ink-muted">
            Any assistant or editor that supports remote MCP servers over Streamable HTTP can connect, in one of two ways.
          </p>
        </div>
        <div className="flex flex-col gap-2">
          <h3 className="text-label text-ink">Sign in (OAuth)</h3>
          <p className="text-body-ui text-ink-secondary">
            For hosted assistants such as Claude and ChatGPT connectors, Claude Desktop and editors that sign in by themselves. A member adds the server address below as a custom connector, signs in to Yuyu, picks this organisation and chooses what the assistant may read. The assistant then acts as that member: it reads only what their role allows, and stops if they leave. Members&apos; connections are listed under Connected members.
          </p>
        </div>
        <h3 className="text-label text-ink">API credential</h3>
        <ol className="flex list-decimal flex-col gap-2 pl-5 text-body-ui text-ink-secondary">
          <li>
            On <Link className="font-semibold text-ink underline underline-offset-4" href={`/dashboard/${organisationSlug}/settings/api`}>API access</Link>, create a client for the assistant with the <span className="font-mono text-sm">mcp:use</span> scope and the scopes of the tools it should use, and copy its credential.
          </li>
          <li>Allow AI assistants above and tick the tool groups it needs.</li>
          <li>Add the server to your assistant with the address and credential below.</li>
        </ol>
        <div className="flex flex-wrap items-center gap-3">
          <Chip tone={connectableClients > 0 ? "success" : "neutral"}>
            {connectableClients === 0 ? "No client with mcp:use" : `${connectableClients} ${connectableClients === 1 ? "client" : "clients"} with mcp:use`}
          </Chip>
          <Button asChild variant="secondary" size="sm">
            <Link href={`/dashboard/${organisationSlug}/settings/api`}>
              <KeyRound aria-hidden className="size-4" />
              Manage API access
            </Link>
          </Button>
        </div>
        <CodeBlock label="Server address" value={serverUrl} />
        <CodeBlock label="Claude Code" value={claudeCode} />
        <CodeBlock label="JSON configuration (Cursor and other clients that use mcpServers)" value={jsonConfig} />
        <CodeBlock label="VS Code (mcp.json)" value={vsCodeConfig} />
        <p className="text-caption text-ink-muted">
          Keep the credential in the assistant&apos;s settings only. Anyone holding it can read and change what its scopes allow, so revoke it on API access when you stop using the assistant.
        </p>
      </section>

      <section aria-labelledby="mcp-usage-title" className={`${sectionCard} flex flex-col gap-4`}>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 id="mcp-usage-title" className="text-h4 text-ink">Recent use</h2>
            <p className="mt-0.5 text-body-ui text-ink-muted">How many times assistants called each tool. Counts only: Yuyu doesn&apos;t keep what they asked or read.</p>
          </div>
          <Chip tone={enabled ? "success" : "neutral"}>{enabled ? "On" : "Off"}</Chip>
        </div>
        <dl className="grid grid-cols-2 gap-3 sm:max-w-md">
          <div className="rounded-xl border border-line p-3">
            <dt className="text-caption text-ink-muted">Last 7 days</dt>
            <dd className="text-h4 text-ink">{usage.last7Days}</dd>
          </div>
          <div className="rounded-xl border border-line p-3">
            <dt className="text-caption text-ink-muted">Last 30 days</dt>
            <dd className="text-h4 text-ink">{usage.last30Days}</dd>
          </div>
        </dl>
        {usage.byTool.length > 0 ? (
          <Table label="Calls per tool in the last 30 days">
            <THead>
              <TR>
                <TH>Tool</TH>
                <TH className="text-right">Calls</TH>
              </TR>
            </THead>
            <TBody>
              {usage.byTool.map((row) => (
                <TR key={row.tool}>
                  <TD className="font-mono text-sm">{row.tool === "resources/read" ? "Resources read" : row.tool}</TD>
                  <TD className="text-right tabular-nums">{row.calls}</TD>
                </TR>
              ))}
            </TBody>
          </Table>
        ) : (
          <p className="text-body-ui text-ink-muted">No calls in the last 30 days.</p>
        )}
      </section>
    </>
  );
}
