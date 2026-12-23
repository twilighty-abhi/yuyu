"use client";

import { useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Callout, Card, SettingsRow } from "@/components/ui/display";
import { Field, Input } from "@/components/ui/field";
import { removeInstanceLogo, saveInstanceBranding, uploadInstanceLogo } from "@/app/actions/instance-branding";
import { DEFAULT_INSTANCE_NAME, HOME_PATH_MAX, INSTANCE_NAME_MAX } from "@/lib/instanceBranding";

export type InstanceBrandingFormValues = { name: string; homePath: string };
type Status = { tone: "success" | "danger"; text: string } | null;

/**
 * Instance name, logo and home page path. Blank fields keep Yuyu's own
 * branding and marketing page. The logo is uploaded and re-encoded on the
 * server; there is no image URL field.
 */
export function InstanceBrandingSettingsForm({ initial, logoSrc }: { initial: InstanceBrandingFormValues; logoSrc: string | null }) {
  const router = useRouter();
  const [values, setValues] = useState(initial);
  const [status, setStatus] = useState<Status>(null);
  const [pending, startTransition] = useTransition();
  const [logoPending, startLogo] = useTransition();
  const fileRef = useRef<HTMLInputElement>(null);
  const [fileChosen, setFileChosen] = useState(false);
  const set = <K extends keyof InstanceBrandingFormValues>(key: K, value: InstanceBrandingFormValues[K]) => setValues((current) => ({ ...current, [key]: value }));

  function save() {
    startTransition(async () => {
      setStatus(null);
      const result = await saveInstanceBranding(values);
      setStatus(result.ok ? { tone: "success", text: "Branding saved." } : { tone: "danger", text: result.error ?? "Could not save the branding." });
      if (result.ok) router.refresh();
    });
  }

  function upload() {
    const file = fileRef.current?.files?.[0];
    if (!file) return;
    startLogo(async () => {
      setStatus(null);
      const form = new FormData();
      form.set("file", file);
      const result = await uploadInstanceLogo(form);
      setStatus(result.ok ? { tone: "success", text: "Logo uploaded." } : { tone: "danger", text: result.error ?? "Could not upload the logo." });
      if (result.ok) {
        if (fileRef.current) fileRef.current.value = "";
        setFileChosen(false);
        router.refresh();
      }
    });
  }

  function removeLogo() {
    startLogo(async () => {
      setStatus(null);
      const result = await removeInstanceLogo();
      setStatus(result.ok ? { tone: "success", text: "Logo removed." } : { tone: "danger", text: result.error ?? "Could not remove the logo." });
      if (result.ok) router.refresh();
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
          title="Branding and home page"
          description={`Your instance's name and logo in page titles, the site header, emails and share images. A small "Powered by Yuyu" credit stays. Leave everything blank to keep the ${DEFAULT_INSTANCE_NAME} branding.`}
        >
          <div className="flex flex-col gap-4">
            <Field label="Instance name" optional helperText={`Plain text, up to ${INSTANCE_NAME_MAX} characters. Used in page titles, email headers and footers, and share images.`}>
              <Input value={values.name} onChange={(event) => set("name", event.target.value)} maxLength={INSTANCE_NAME_MAX} placeholder={DEFAULT_INSTANCE_NAME} autoComplete="off" />
            </Field>
            <div className="flex flex-col gap-2">
              <span className="text-label text-ink">Logo</span>
              {logoSrc ? (
                // eslint-disable-next-line @next/next/no-img-element -- application-served upload derivative
                <img src={logoSrc} alt="Current instance logo" className="h-10 w-auto max-w-[240px] self-start rounded-md border border-line bg-canvas object-contain p-1" />
              ) : (
                <p className="text-body-ui text-ink-muted">No logo uploaded; the site shows {initial.name.trim() ? "the instance name" : `the ${DEFAULT_INSTANCE_NAME} logo`}.</p>
              )}
              <div className="flex flex-wrap items-center gap-3">
                <input
                  ref={fileRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  aria-label="Choose a logo image"
                  onChange={(event) => setFileChosen(Boolean(event.target.files?.length))}
                  className="min-w-0 max-w-full text-body-ui text-ink-secondary file:mr-3 file:rounded-full file:border file:border-line file:bg-canvas file:px-3 file:py-1.5 file:text-label file:text-ink"
                />
                <Button type="button" onClick={upload} loading={logoPending} disabled={!fileChosen || pending}>Upload logo</Button>
                {logoSrc ? <Button type="button" variant="quiet" onClick={removeLogo} disabled={logoPending || pending}>Remove logo</Button> : null}
              </div>
              <p className="text-caption text-ink-muted">JPEG, PNG or WebP, up to 2 MB. A wide logo works best; it is resized to fit 800 × 240 and re-encoded, and its metadata is removed.</p>
            </div>
            <Field label="Home page path" optional helperText={`Visitors to / are sent here instead of the Yuyu marketing page, for example /my-organisation or /my-organisation/my-event. A path on this site only, up to ${HOME_PATH_MAX} characters. Blank shows the marketing page.`}>
              <Input value={values.homePath} onChange={(event) => set("homePath", event.target.value)} maxLength={HOME_PATH_MAX} placeholder="/my-organisation" autoComplete="off" spellCheck={false} />
            </Field>
          </div>
        </SettingsRow>
      </Card>
      <div className="flex flex-wrap gap-3">
        <Button type="submit" variant="primary" loading={pending} disabled={logoPending}>Save branding</Button>
      </div>
    </form>
  );
}
