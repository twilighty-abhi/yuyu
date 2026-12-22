"use client";

import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { SwitchRow } from "@/components/ui/choice";
import { Callout, Card, SettingsRow } from "@/components/ui/display";
import { Field, Input, Textarea } from "@/components/ui/field";
import { resetPrivacySettings, savePrivacySettings } from "@/app/actions/instance-settings";
import {
  DEFAULT_PRIVACY_CHILDREN_TEXT,
  PRIVACY_CHILDREN_TEXT_MAX,
  PRIVACY_CONTACT_EMAIL_MAX,
  PRIVACY_OPERATOR_NAME_MAX,
} from "@/lib/privacyPolicy";

export type PrivacyFormValues = { operatorName: string; contactEmail: string; childrenEnabled: boolean; childrenText: string };
type Status = { tone: "success" | "danger"; text: string } | null;

const EMPTY: PrivacyFormValues = { operatorName: "", contactEmail: "", childrenEnabled: false, childrenText: "" };

/**
 * The operator's details on the public privacy page (/privacy). With every
 * field blank and the children's section off, the page shows the built-in
 * policy unchanged.
 */
export function PrivacySettingsForm({ initial, customPolicySaved = false }: { initial: PrivacyFormValues; customPolicySaved?: boolean }) {
  const [values, setValues] = useState(initial);
  const [status, setStatus] = useState<Status>(null);
  const [pending, startTransition] = useTransition();
  const [resetting, startReset] = useTransition();
  const set = <K extends keyof PrivacyFormValues>(key: K, value: PrivacyFormValues[K]) => setValues((current) => ({ ...current, [key]: value }));

  function save() {
    startTransition(async () => {
      setStatus(null);
      const result = await savePrivacySettings(values);
      setStatus(result.ok ? { tone: "success", text: "Privacy page saved." } : { tone: "danger", text: result.error ?? "Could not save the privacy page." });
    });
  }

  function reset() {
    startReset(async () => {
      setStatus(null);
      const result = await resetPrivacySettings();
      if (result.ok) setValues(EMPTY);
      setStatus(result.ok ? { tone: "success", text: "Privacy page reset to the built-in policy." } : { tone: "danger", text: result.error ?? "Could not reset the privacy page." });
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
      {customPolicySaved ? (
        <Callout tone="info">Your own privacy policy text is saved under Legal pages and replaces the built-in policy, so these settings do not change the public page until you reset that text.</Callout>
      ) : null}
      {status ? <Callout tone={status.tone} role={status.tone === "success" ? "status" : "alert"}>{status.text}</Callout> : null}
      <Card padding="none" className="rounded-2xl px-5">
        <SettingsRow
          title="Privacy page"
          description="Who runs this instance and how to reach them about personal information, shown on the public privacy page. Leave everything blank to show the built-in policy unchanged. Have the final wording reviewed by a person who knows the law that applies to you."
        >
          <div className="flex flex-col gap-4">
            <Field label="Operator name" optional helperText={`The organisation that runs this instance. Plain text, up to ${PRIVACY_OPERATOR_NAME_MAX} characters.`}>
              <Input value={values.operatorName} onChange={(event) => set("operatorName", event.target.value)} maxLength={PRIVACY_OPERATOR_NAME_MAX} autoComplete="organization" />
            </Field>
            <Field label="Privacy contact email" optional helperText="Where people send questions and requests about their information.">
              <Input type="email" inputMode="email" value={values.contactEmail} onChange={(event) => set("contactEmail", event.target.value)} maxLength={PRIVACY_CONTACT_EMAIL_MAX} autoComplete="email" />
            </Field>
            <SwitchRow
              label="Children's section"
              description="Replace the built-in “Children” paragraph with one that explains what event groups collect about minors, why, who sees it and when it is deleted. Turn this on if events on this instance collect details for minors."
              checked={values.childrenEnabled}
              onCheckedChange={(checked) => set("childrenEnabled", checked)}
            />
            {values.childrenEnabled ? (
              <Field label="Children's section text" optional helperText={`Plain text; leave a blank line between paragraphs. Blank uses the built-in text shown as the placeholder. Up to ${PRIVACY_CHILDREN_TEXT_MAX} characters.`}>
                <Textarea value={values.childrenText} onChange={(event) => set("childrenText", event.target.value)} maxLength={PRIVACY_CHILDREN_TEXT_MAX} rows={10} placeholder={DEFAULT_PRIVACY_CHILDREN_TEXT} />
              </Field>
            ) : null}
            {values.childrenEnabled && !values.childrenText.trim() ? (
              <div className="flex">
                <Button type="button" size="sm" onClick={() => set("childrenText", DEFAULT_PRIVACY_CHILDREN_TEXT)}>Start from the built-in text</Button>
              </div>
            ) : null}
          </div>
        </SettingsRow>
      </Card>
      <div className="flex flex-wrap gap-3">
        <Button type="submit" variant="primary" loading={pending} disabled={resetting}>Save privacy page</Button>
        <Button type="button" onClick={reset} loading={resetting} disabled={pending}>Reset to built-in policy</Button>
      </div>
    </form>
  );
}
