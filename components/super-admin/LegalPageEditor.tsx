"use client";

import { useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { CheckboxField, SegmentedControl } from "@/components/ui/choice";
import { Callout, Card, CardHeader } from "@/components/ui/display";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Field, Textarea } from "@/components/ui/field";
import { LegalBlocks } from "@/components/legal/LegalBlocks";
import { resetLegalPage, saveLegalPage } from "@/app/actions/legal-pages";
import { LEGAL_BODY_MAX, parseLegalMarkup } from "@/lib/legalMarkup";
import type { LegalPageKey } from "@/lib/legalPages";

type Status = { tone: "success" | "danger"; text: string } | null;

export type LegalPageEditorProps = {
  page: LegalPageKey;
  title: string;
  /** The public path, e.g. /terms. */
  href: string;
  /** The saved custom text, or "" when the built-in text is shown. */
  savedBody: string;
  /** The built-in text in the editable format (with today's settings applied). */
  builtInBody: string;
  /** "Last updated" as the public page shows it now. */
  updated: string;
  /** Extra guidance shown above the editor. */
  note?: string;
};

/**
 * Edits the whole text of /privacy or /terms in a small Markdown subset
 * (lib/legalMarkup.ts). Starts from the saved text, or from the built-in text
 * so the operator edits rather than starts blank. The preview uses the same
 * parser and renderer as the public page.
 */
export function LegalPageEditor({ page, title, href, savedBody, builtInBody, updated, note }: LegalPageEditorProps) {
  const router = useRouter();
  const [custom, setCustom] = useState(Boolean(savedBody));
  const [body, setBody] = useState(savedBody || builtInBody);
  const [mode, setMode] = useState<"edit" | "preview">("edit");
  const [keepDate, setKeepDate] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [status, setStatus] = useState<Status>(null);
  const [saving, startSave] = useTransition();
  const [resetting, startReset] = useTransition();
  const preview = useMemo(() => (mode === "preview" ? parseLegalMarkup(body) : null), [mode, body]);
  const fieldId = `legal-${page}-body`;

  function save() {
    startSave(async () => {
      setStatus(null);
      let result: Awaited<ReturnType<typeof saveLegalPage>>;
      try {
        result = await saveLegalPage({ page, body, keepDate: custom && keepDate });
      } catch {
        setStatus({ tone: "danger", text: "Could not reach the server. Try again." });
        return;
      }
      if (result.ok) {
        setCustom(true);
        setKeepDate(false);
        router.refresh();
      }
      setStatus(result.ok ? { tone: "success", text: `${title} saved. The public page shows your text.` } : { tone: "danger", text: result.error ?? `Could not save the ${title.toLowerCase()}.` });
    });
  }

  function reset() {
    startReset(async () => {
      setStatus(null);
      let result: Awaited<ReturnType<typeof resetLegalPage>>;
      try {
        result = await resetLegalPage({ page });
      } catch {
        setStatus({ tone: "danger", text: "Could not reach the server. Try again." });
        return;
      } finally {
        setConfirmReset(false);
      }
      if (result.ok) {
        setCustom(false);
        setBody(builtInBody);
        setKeepDate(false);
        router.refresh();
      }
      setStatus(result.ok ? { tone: "success", text: `${title} reset to the built-in text.` } : { tone: "danger", text: result.error ?? `Could not reset the ${title.toLowerCase()}.` });
    });
  }

  return (
    <Card as="section" aria-labelledby={`${fieldId}-heading`} className="flex flex-col gap-5 rounded-2xl">
      <CardHeader
        className="mb-0"
        title={<span id={`${fieldId}-heading`}>{title}</span>}
        description={
          <>
            {custom ? "Showing your own text" : "Showing the built-in text"} on <a href={href} className="font-medium text-ink underline underline-offset-4">{href}</a>. Last updated {updated}.
          </>
        }
        action={
          <SegmentedControl
            size="sm"
            ariaLabel={`${title} editor view`}
            value={mode}
            onValueChange={setMode}
            options={[{ value: "edit", label: "Edit" }, { value: "preview", label: "Preview" }]}
          />
        }
      />
      {note ? <Callout tone="info">{note}</Callout> : null}
      {status ? <Callout tone={status.tone} role={status.tone === "success" ? "status" : "alert"}>{status.text}</Callout> : null}
      {mode === "edit" ? (
        <Field
          id={fieldId}
          label={`${title} text`}
          helperText={`“## ” starts a section, “### ” a subheading, a blank line a new paragraph, “- ” a bullet and “1. ” a numbered item. **bold** and [link text](https://example.org) work; links can be full http(s) addresses, paths on this site such as /help, or mailto:. HTML is shown as typed. Up to ${LEGAL_BODY_MAX.toLocaleString("en-GB")} characters (${body.length.toLocaleString("en-GB")} now).`}
        >
          <Textarea value={body} onChange={(event) => setBody(event.target.value)} maxLength={LEGAL_BODY_MAX} rows={24} spellCheck className="font-mono text-[13px] leading-relaxed" />
        </Field>
      ) : (
        <div aria-label={`${title} preview`} role="region" className="flex max-h-[640px] flex-col gap-6 overflow-y-auto rounded-xl border border-line p-5">
          {preview && preview.intro.length === 0 && preview.sections.length === 0 ? <p className="text-body-ui text-ink-muted">Nothing to show yet.</p> : null}
          {preview?.intro.length ? <div className="flex flex-col gap-3"><LegalBlocks blocks={preview.intro} /></div> : null}
          {preview?.sections.map((section) => (
            <div key={section.id} className="flex flex-col gap-3">
              <h2 className="text-h3 text-ink">{section.title}</h2>
              <LegalBlocks blocks={section.blocks} />
            </div>
          ))}
          {preview?.rejectedLinks.length ? (
            <Callout tone="warning">These links are not allowed and show as plain text: {preview.rejectedLinks.slice(0, 5).map((link) => `“${link.slice(0, 80)}”`).join(", ")}.</Callout>
          ) : null}
        </div>
      )}
      {custom ? (
        <CheckboxField
          label="Minor correction: keep the “Last updated” date"
          description="Leave this off when the meaning changes, so readers can see the page has been updated."
          checked={keepDate}
          onCheckedChange={(checked) => setKeepDate(checked === true)}
        />
      ) : null}
      <div className="flex flex-wrap gap-3">
        <Button type="button" variant="primary" onClick={save} loading={saving} disabled={resetting}>Save {title.toLowerCase()}</Button>
        {!custom && body !== builtInBody ? <Button type="button" onClick={() => setBody(builtInBody)} disabled={saving || resetting}>Start again from the built-in text</Button> : null}
        {custom ? <Button type="button" onClick={() => setConfirmReset(true)} disabled={saving || resetting}>Reset to built-in text</Button> : null}
      </div>
      <ConfirmDialog
        open={confirmReset}
        title={`Reset the ${title.toLowerCase()}?`}
        message={`${href} goes back to the built-in text and its date, and your saved text is deleted. Copy it first if you want to keep it.`}
        confirmLabel="Reset to built-in text"
        loading={resetting}
        onConfirm={reset}
        onCancel={() => setConfirmReset(false)}
      />
    </Card>
  );
}
