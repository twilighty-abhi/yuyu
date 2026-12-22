"use client";

import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { CheckboxField, SwitchRow } from "@/components/ui/choice";
import { Callout, Card, SettingsRow } from "@/components/ui/display";
import { Field, Input, Textarea } from "@/components/ui/field";
import { resetHostingCreditSettings, saveHostingCreditSettings } from "@/app/actions/instance-settings";
import {
  DEFAULT_HOSTING_CREDIT,
  HOSTING_CREDIT_DESCRIPTION_MAX,
  HOSTING_CREDIT_NAME_MAX,
  HOSTING_CREDIT_URL_MAX,
  isCustomHostingProviderName,
} from "@/lib/hostingCredit";

export type HostingCreditFormValues = { enabled: boolean; name: string; url: string; description: string; showLogo: boolean };
type Status = { tone: "success" | "danger"; text: string } | null;

/**
 * The public "Hosted on" credit (About page and footers). Blank fields use the
 * built-in default; only the default provider has a logo, because the credit
 * never loads images from other sites.
 */
export function HostingCreditSettingsForm({ initial }: { initial: HostingCreditFormValues }) {
  const [values, setValues] = useState(initial);
  const [status, setStatus] = useState<Status>(null);
  const [pending, startTransition] = useTransition();
  const [resetting, startReset] = useTransition();
  const customName = isCustomHostingProviderName(values.name);
  const set = <K extends keyof HostingCreditFormValues>(key: K, value: HostingCreditFormValues[K]) => setValues((current) => ({ ...current, [key]: value }));

  function save() {
    startTransition(async () => {
      setStatus(null);
      const result = await saveHostingCreditSettings(values);
      setStatus(result.ok ? { tone: "success", text: "Hosting credit saved." } : { tone: "danger", text: result.error ?? "Could not save the hosting credit." });
    });
  }

  function reset() {
    startReset(async () => {
      setStatus(null);
      const result = await resetHostingCreditSettings();
      if (result.ok) setValues({ enabled: true, name: "", url: "", description: "", showLogo: true });
      setStatus(result.ok ? { tone: "success", text: "Hosting credit reset to the default." } : { tone: "danger", text: result.error ?? "Could not reset the hosting credit." });
    });
  }

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
      className="flex flex-col gap-5"
    >
      {status ? <Callout tone={status.tone} role={status.tone === "success" ? "status" : "alert"}>{status.text}</Callout> : null}
      <Card padding="none" className="rounded-2xl px-5">
        <SettingsRow
          title="Hosting credit"
          description={`The "Hosted on" credit on the About page and in the site and event footers. Leave a field blank to use the default (${DEFAULT_HOSTING_CREDIT.name}).`}
        >
          <div className="flex flex-col gap-4">
            <SwitchRow label="Show the hosting credit" description="When off, the About page card and the footer credit are hidden." checked={values.enabled} onCheckedChange={(checked) => set("enabled", checked)} />
            <Field label="Provider name" optional helperText={`Plain text, up to ${HOSTING_CREDIT_NAME_MAX} characters.`}>
              <Input value={values.name} onChange={(event) => set("name", event.target.value)} maxLength={HOSTING_CREDIT_NAME_MAX} placeholder={DEFAULT_HOSTING_CREDIT.name} autoComplete="off" />
            </Field>
            <Field label="Link" optional helperText={customName ? "A full https:// address. Without one, the name is shown as plain text." : `A full https:// address. Blank uses ${DEFAULT_HOSTING_CREDIT.url}.`}>
              <Input type="url" inputMode="url" value={values.url} onChange={(event) => set("url", event.target.value)} maxLength={HOSTING_CREDIT_URL_MAX} placeholder={customName ? "https://" : DEFAULT_HOSTING_CREDIT.url} autoComplete="off" />
            </Field>
            <Field label="Description" optional helperText={`Shown on the About page card. Plain text, up to ${HOSTING_CREDIT_DESCRIPTION_MAX} characters.`}>
              <Textarea value={values.description} onChange={(event) => set("description", event.target.value.replace(/\s*[\r\n]+\s*/g, " "))} maxLength={HOSTING_CREDIT_DESCRIPTION_MAX} rows={3} placeholder={customName ? `This copy of Yuyu runs on ${values.name.trim()}.` : DEFAULT_HOSTING_CREDIT.description.join(" ")} />
            </Field>
            <CheckboxField
              label={`Show the built-in ${DEFAULT_HOSTING_CREDIT.name} logo`}
              description={customName ? `Only available for ${DEFAULT_HOSTING_CREDIT.name}. Other providers are shown by name, because the credit never loads images from other sites.` : "When off, the About page card shows the provider name as text."}
              checked={values.showLogo && !customName}
              disabled={customName}
              onCheckedChange={(checked) => set("showLogo", checked === true)}
            />
          </div>
        </SettingsRow>
      </Card>
      <div className="flex flex-wrap gap-3">
        <Button type="submit" variant="primary" loading={pending} disabled={resetting}>Save hosting credit</Button>
        <Button type="button" onClick={reset} loading={resetting} disabled={pending}>Reset to default</Button>
      </div>
    </form>
  );
}
