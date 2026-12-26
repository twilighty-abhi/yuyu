"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { CheckboxField, SwitchRow } from "@/components/ui/choice";
import { Callout, Chip } from "@/components/ui/display";
import { useToast } from "@/components/feedback/ToastProvider";
import { updateMcpSettingsAction } from "@/app/actions/mcp-settings";
import { MCP_TOOLS, MCP_TOOL_GROUPS, MCP_TOOL_GROUP_DEFINITIONS, mcpToolsInGroup, type McpToolGroup } from "@/lib/mcp/tools";

const sectionCard = "rounded-2xl border border-line bg-canvas p-5 sm:p-6";

/**
 * Organisation settings → AI assistants (MCP) (docs/MCP.md): the switch and
 * the tool groups. The server re-checks that the caller is the owner, and
 * asks for a fresh sign-in before giving assistants more access.
 */
export function McpSettingsForm({ organisationSlug, initial }: {
  organisationSlug: string;
  initial: { enabled: boolean; toolGroups: McpToolGroup[] };
}) {
  const router = useRouter();
  const { showToast } = useToast();
  const [pending, startTransition] = useTransition();
  const [enabled, setEnabled] = useState(initial.enabled);
  const [groups, setGroups] = useState<McpToolGroup[]>(initial.toolGroups);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");

  const dirty = enabled !== initial.enabled
    || groups.length !== initial.toolGroups.length
    || groups.some((group) => !initial.toolGroups.includes(group));

  const save = () => {
    setError("");
    startTransition(async () => {
      const result = await updateMcpSettingsAction({ organisationSlug, enabled, toolGroups: MCP_TOOL_GROUPS.filter((group) => groups.includes(group)) });
      if (!result.ok) {
        setError(result.error);
        showToast(result.error, "error");
        return;
      }
      const message = result.data.enabled ? "AI assistant settings saved." : "AI assistants are off.";
      setStatus(message);
      showToast(message, "success");
      router.refresh();
    });
  };

  return (
    <section aria-labelledby="mcp-access-title" className={`${sectionCard} flex flex-col gap-5`}>
      <p role="status" aria-live="polite" className="sr-only">{status}</p>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 id="mcp-access-title" className="text-h4 text-ink">Access</h2>
          <p className="mt-0.5 text-body-ui text-ink-muted">
            Assistants connect with an API credential that has the <span className="font-mono text-sm">mcp:use</span> scope, or by a member signing in. They see only the tools of the groups you allow here, and only those the credential&apos;s scopes, or the member&apos;s role and choices, cover.
          </p>
        </div>
        <Chip tone={initial.enabled ? "success" : "neutral"}>{initial.enabled ? "On" : "Off"}</Chip>
      </div>

      <SwitchRow
        label="Allow AI assistants"
        description="Turning this off refuses every assistant at once, whatever its credential allows."
        checked={enabled}
        onCheckedChange={setEnabled}
        disabled={pending}
      />

      <fieldset className="flex flex-col gap-3" disabled={pending}>
        <legend className="text-label text-ink">Tool groups</legend>
        <p className="text-body-ui text-ink-muted">Groups marked “Personal data” let assistants read people&apos;s details. Groups marked “Changes data” let assistants register people, check them in, create and publish events or save email template drafts, when the credential also has the write scope for each. Allow them only when your assistant needs them.</p>
        <div className="grid gap-4 md:grid-cols-3">
          {MCP_TOOL_GROUPS.map((group) => {
            const definition = MCP_TOOL_GROUP_DEFINITIONS[group];
            return (
              <div key={group} className="flex flex-col gap-2 rounded-xl border border-line p-4">
                <CheckboxField
                  label={<span className="font-semibold">{definition.label}</span>}
                  description={`${definition.personalData ? "Personal data: " : ""}${definition.changesData ? "Changes data: " : ""}${definition.description}`}
                  checked={groups.includes(group)}
                  onCheckedChange={(checked) =>
                    setGroups((current) => (checked === true ? [...current.filter((item) => item !== group), group] : current.filter((item) => item !== group)))
                  }
                />
                <ul className="ml-7 flex flex-col gap-0.5 text-caption text-ink-muted" aria-label={`${definition.label} tools`}>
                  {mcpToolsInGroup(group).map((tool) => (
                    <li key={tool}>
                      <span className="font-mono">{tool}</span> <span className="text-ink-muted">({MCP_TOOLS[tool].scope})</span>
                    </li>
                  ))}
                </ul>
              </div>
            );
          })}
        </div>
      </fieldset>

      {enabled && groups.length === 0 ? (
        <Callout tone="warning">With no tool group allowed, assistants can connect but can only read the email template guide.</Callout>
      ) : null}
      {error ? <Callout tone="danger" role="alert">{error}</Callout> : null}

      <div>
        <Button variant="primary" onClick={save} disabled={!dirty} loading={pending} loadingLabel="Saving">
          Save
        </Button>
      </div>
    </section>
  );
}
