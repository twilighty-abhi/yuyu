"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Bot, Braces, Download, FileUp, Info, Monitor, RotateCcw, Send, Smartphone, Sparkles, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Callout, Chip } from "@/components/ui/display";
import { Field, Input, Textarea } from "@/components/ui/field";
import { ConfirmDialog, Dialog, DialogBody, DialogContent, DialogHeader } from "@/components/ui/dialog";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/menu";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ColorPicker } from "@/components/ui/color-picker";
import { useToast } from "@/components/feedback/ToastProvider";
import { BroadcastPreviewFrame } from "@/components/broadcasts/BroadcastPreviewFrame";
import { discardEmailTemplateDraft, previewEmailTemplate, resetEmailTemplate, saveEmailTemplate, sendEmailTemplateTest } from "@/app/actions/email-templates";
import { EMAIL_LAYOUT_KIND, EMAIL_TEMPLATE_HTML_MAX, variablesFor, type EmailTemplateId, type TemplateVariableDef } from "@/lib/emailTemplates/catalog";
import { DEFAULT_TEMPLATE_ACCENT, type TemplateIssue } from "@/lib/emailTemplates/engine";
import { contentPresets, LAYOUT_PRESETS, type EmailTemplatePreset } from "@/lib/emailTemplates/presets";
import type { EmailTemplateDraftForEditor } from "@/lib/emailTemplates/management";
import { cn } from "@/lib/cn";

type Draft = { html: string; subject: string | null; accentColor: string };
type PreviewState = { subject: string; html: string; text: string } | null;

/** Uploads larger than this are refused before reading (the saved limit is checked on the server). */
const UPLOAD_MAX_BYTES = 300_000;
const BRAND_SWATCHES = ["#18181B", "#2563EB", "#0F766E", "#7C3AED", "#DB2777", "#EA580C", "#CA8A04", "#15803D"];

const TYPE_LABELS: Record<TemplateVariableDef["type"], string> = {
  text: "Text",
  url: "Link",
  secretUrl: "Private link",
  imageUrl: "Image",
  html: "Block",
  flag: "Yes/no",
  color: "Colour",
};

function snippetFor(variable: TemplateVariableDef): string {
  if (variable.type === "flag") return `{{#if ${variable.name}}}…{{/if}}`;
  if (variable.type === "url" || variable.type === "secretUrl") return `<a href="{{${variable.name}}}">${variable.label}</a>`;
  if (variable.type === "imageUrl") return `{{#if ${variable.name}}}<img src="{{${variable.name}}}" alt="" height="40">{{/if}}`;
  return `{{${variable.name}}}`;
}

function downloadFile(name: string, content: string) {
  const url = URL.createObjectURL(new Blob([content], { type: "text/html;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function EmailTemplateEditor(props: {
  organisationSlug: string;
  kind: EmailTemplateId;
  initial: Draft;
  customised: boolean;
  layoutCustomised: boolean;
  layoutHref: string;
  /** A draft an AI assistant saved through MCP, waiting for review; it is used only once saved here. */
  assistantDraft?: (EmailTemplateDraftForEditor & { savedLabel: string }) | null;
}) {
  const { organisationSlug, kind } = props;
  const isLayout = kind === EMAIL_LAYOUT_KIND;
  const router = useRouter();
  const { showToast } = useToast();
  const [saved, setSaved] = useState<Draft>(props.initial);
  const [draft, setDraft] = useState<Draft>(props.initial);
  const [customised, setCustomised] = useState(props.customised);
  const [issues, setIssues] = useState<TemplateIssue[]>([]);
  const [preview, setPreview] = useState<PreviewState>(null);
  const [previewing, setPreviewing] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [width, setWidth] = useState<"desktop" | "mobile">("desktop");
  const [presetsOpen, setPresetsOpen] = useState(false);
  const [pendingPreset, setPendingPreset] = useState<EmailTemplatePreset | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  // The assistant draft loaded into the editor: saving then removes it (unless the assistant saved a newer one).
  const [loadedDraft, setLoadedDraft] = useState<{ id: string; savedAt: string } | null>(null);
  const [discarding, startDiscarding] = useTransition();
  const [saving, startSaving] = useTransition();
  const [testing, startTesting] = useTransition();
  const [resetting, startResetting] = useTransition();
  const codeRef = useRef<HTMLTextAreaElement | null>(null);
  const subjectRef = useRef<HTMLInputElement | null>(null);
  const [focusTarget, setFocusTarget] = useState<"code" | "subject">("code");
  const fileRef = useRef<HTMLInputElement | null>(null);
  const request = useRef(0);

  const variables = useMemo(() => variablesFor(kind), [kind]);
  const presets = useMemo(() => (isLayout ? LAYOUT_PRESETS : contentPresets(kind as Exclude<EmailTemplateId, typeof EMAIL_LAYOUT_KIND>)), [isLayout, kind]);
  const dirty = draft.html !== saved.html || draft.subject !== saved.subject || (isLayout && draft.accentColor !== saved.accentColor);
  const errors = issues.filter((issue) => issue.severity === "error");
  const warnings = issues.filter((issue) => issue.severity === "warning");
  const cleaned = issues.filter((issue) => issue.severity === "cleaned");
  const lineCount = useMemo(() => draft.html.split("\n").length, [draft.html]);

  const payload = useCallback(
    (value: Draft) => ({ organisationSlug, kind, html: value.html, subject: isLayout ? null : value.subject, accentColor: isLayout ? value.accentColor : null }),
    [organisationSlug, kind, isLayout],
  );

  // Live preview: checked and rendered on the server, a moment after typing stops.
  useEffect(() => {
    const current = ++request.current;
    const timer = setTimeout(async () => {
      setPreviewing(true);
      try {
        const result = await previewEmailTemplate(payload(draft));
        if (current !== request.current) return;
        if (!result.ok) {
          setPreviewError(result.error);
          return;
        }
        setPreviewError(null);
        setIssues(result.data?.issues ?? []);
        if (result.data?.email) setPreview(result.data.email);
      } catch {
        if (current === request.current) setPreviewError("The preview could not be updated.");
      } finally {
        if (current === request.current) setPreviewing(false);
      }
    }, 450);
    return () => clearTimeout(timer);
  }, [draft, payload]);

  // Leaving with unsaved changes asks first.
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  const insert = (text: string) => {
    if (!isLayout && focusTarget === "subject" && subjectRef.current) {
      const input = subjectRef.current;
      const start = input.selectionStart ?? input.value.length;
      const end = input.selectionEnd ?? start;
      const next = `${input.value.slice(0, start)}${text}${input.value.slice(end)}`;
      setDraft((value) => ({ ...value, subject: next }));
      requestAnimationFrame(() => {
        input.focus();
        input.setSelectionRange(start + text.length, start + text.length);
      });
      return;
    }
    const area = codeRef.current;
    if (!area) return;
    const start = area.selectionStart ?? area.value.length;
    const end = area.selectionEnd ?? start;
    const next = `${area.value.slice(0, start)}${text}${area.value.slice(end)}`;
    setDraft((value) => ({ ...value, html: next }));
    requestAnimationFrame(() => {
      area.focus();
      area.setSelectionRange(start + text.length, start + text.length);
    });
  };

  const goToLine = (line: number) => {
    const area = codeRef.current;
    if (!area) return;
    const lines = area.value.split("\n");
    const start = lines.slice(0, line - 1).reduce((total, text) => total + text.length + 1, 0);
    const end = start + (lines[line - 1]?.length ?? 0);
    area.focus();
    area.setSelectionRange(start, end);
    // Scroll the selected line into view (about 20px per line in the mono text).
    area.scrollTop = Math.max(0, (line - 4) * 20);
  };

  const applyPreset = (preset: EmailTemplatePreset) => {
    setDraft((value) => ({ ...value, html: preset.html, subject: isLayout ? null : (preset.subject ?? value.subject) }));
    setPresetsOpen(false);
    setPendingPreset(null);
    showToast(`“${preset.name}” loaded. Review the preview, then save.`, "info");
  };

  const choosePreset = (preset: EmailTemplatePreset) => {
    if (draft.html.trim() && draft.html !== saved.html) setPendingPreset(preset);
    else applyPreset(preset);
  };

  const upload = async (file: File | undefined) => {
    if (!file) return;
    if (!/\.html?$/i.test(file.name) && file.type !== "text/html") {
      showToast("Choose an .html file.", "error");
      return;
    }
    if (file.size > UPLOAD_MAX_BYTES) {
      showToast(`That file is ${Math.ceil(file.size / 1000)} KB; templates can be up to ${EMAIL_TEMPLATE_HTML_MAX / 1000} KB.`, "error");
      return;
    }
    const text = await file.text();
    setDraft((value) => ({ ...value, html: text }));
    showToast("HTML loaded. It is checked and cleaned before saving; see the notes below the editor.", "info");
  };

  const reviewAssistantDraft = () => {
    const pending = props.assistantDraft;
    if (!pending) return;
    setDraft((value) => ({
      html: pending.html,
      subject: isLayout ? null : (pending.subject ?? value.subject),
      accentColor: isLayout ? (pending.accentColor ?? value.accentColor) : value.accentColor,
    }));
    setLoadedDraft({ id: pending.id, savedAt: pending.savedAt });
    showToast("Assistant draft loaded. Review the preview, then save to use it.", "info");
  };

  const discardAssistantDraft = () => {
    const pending = props.assistantDraft;
    if (!pending) return;
    startDiscarding(async () => {
      const result = await discardEmailTemplateDraft({ organisationSlug, kind, draftId: pending.id });
      if (!result.ok) {
        showToast(result.error, "error");
        return;
      }
      if (loadedDraft?.id === pending.id) {
        setDraft(saved);
        setLoadedDraft(null);
      }
      setConfirmDiscard(false);
      showToast("Assistant draft discarded.", "success");
      router.refresh();
    });
  };

  const save = () => {
    startSaving(async () => {
      const result = await saveEmailTemplate({ ...payload(draft), ...(loadedDraft ? { fromDraft: loadedDraft } : {}) });
      if (!result.ok) {
        if (result.issues) setIssues(result.issues);
        showToast(result.error, "error");
        return;
      }
      const next: Draft = { html: result.data!.html, subject: result.data!.subject, accentColor: draft.accentColor };
      setSaved(next);
      setDraft(next);
      setCustomised(true);
      setLoadedDraft(null);
      const cleanedCount = result.data!.issues.filter((issue) => issue.severity === "cleaned").length;
      showToast(cleanedCount > 0 ? "Saved. Unsupported parts were removed; the editor shows what was kept." : "Saved. New emails use this design.", "success");
      router.refresh();
    });
  };

  const sendTest = () => {
    startTesting(async () => {
      const result = await sendEmailTemplateTest(payload(draft));
      if (!result.ok) {
        if (result.issues) setIssues(result.issues);
        showToast(result.error, "error");
        return;
      }
      showToast(`Test email on its way to ${result.data?.to}.`, "success");
    });
  };

  const reset = () => {
    startResetting(async () => {
      const result = await resetEmailTemplate({ organisationSlug, kind });
      if (!result.ok) {
        showToast(result.error, "error");
        return;
      }
      const standard = presets.find((preset) => preset.id === "standard") ?? presets[0]!;
      const next: Draft = { html: standard.html, subject: isLayout ? null : (standard.subject ?? null), accentColor: DEFAULT_TEMPLATE_ACCENT };
      setSaved(next);
      setDraft(next);
      setCustomised(false);
      setConfirmReset(false);
      showToast("Back to Yuyu's design.", "success");
      router.refresh();
    });
  };

  return (
    <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
      <ConfirmDialog
        open={pendingPreset !== null}
        title="Replace your changes?"
        message={`Loading “${pendingPreset?.name ?? ""}” replaces the HTML in the editor. Your saved template is unchanged until you save.`}
        confirmLabel="Load preset"
        destructive={false}
        onConfirm={() => pendingPreset && applyPreset(pendingPreset)}
        onCancel={() => setPendingPreset(null)}
      />
      <ConfirmDialog
        open={confirmReset}
        title={isLayout ? "Go back to Yuyu's layout?" : "Go back to Yuyu's email?"}
        message={isLayout ? "Your layout is deleted and every email uses Yuyu's own frame again. Emails you designed keep their content." : "Your version of this email is deleted and Yuyu's own is sent again."}
        confirmLabel="Reset"
        loading={resetting}
        onConfirm={reset}
        onCancel={() => setConfirmReset(false)}
      />
      <ConfirmDialog
        open={confirmDiscard}
        title="Discard the assistant's draft?"
        message="The draft is deleted. Your saved template and the emails Yuyu sends don't change."
        confirmLabel="Discard draft"
        loading={discarding}
        onConfirm={discardAssistantDraft}
        onCancel={() => setConfirmDiscard(false)}
      />
      <Dialog open={presetsOpen} onOpenChange={setPresetsOpen}>
        <DialogContent size="lg">
          <DialogHeader title="Start from a preset" description={isLayout ? "Each layout uses your brand colour and logo. You can edit everything afterwards." : "Each preset uses your layout and brand colour. You can edit everything afterwards."} />
          <DialogBody>
            <ul className="grid gap-3 sm:grid-cols-2">
              {presets.map((preset) => (
                <li key={preset.id}>
                  <button
                    type="button"
                    onClick={() => choosePreset(preset)}
                    className="flex h-full w-full flex-col gap-1 rounded-xl border border-line p-4 text-left transition-colors hover:border-ink-muted hover:bg-subtle focus-visible:outline-2 focus-visible:outline-offset-2"
                  >
                    <span className="text-body-ui font-semibold text-ink">{preset.name}</span>
                    <span className="text-caption text-ink-muted">{preset.description}</span>
                  </button>
                </li>
              ))}
            </ul>
          </DialogBody>
        </DialogContent>
      </Dialog>

      <section aria-label="Template editor" className="flex min-w-0 flex-col gap-4">
        {props.assistantDraft ? (
          <Callout tone="info" title="Draft from an AI assistant">
            <p className="text-body-ui">
              {props.assistantDraft.savedBy ? <>The API client <strong>{props.assistantDraft.savedBy}</strong></> : "An AI assistant"} saved a draft of this email.{" "}
              {loadedDraft?.id === props.assistantDraft.id
                ? "It is in the editor now. Check the preview, then save to use it."
                : "It is not used until you review it and save it here."}
            </p>
            <p className="mt-1 text-caption text-ink-muted">Saved {props.assistantDraft.savedLabel}</p>
            <div className="mt-3 flex flex-wrap gap-2">
              {loadedDraft?.id !== props.assistantDraft.id ? (
                <Button variant="secondary" size="sm" onClick={reviewAssistantDraft}>
                  <Bot aria-hidden className="size-4" />
                  Review draft
                </Button>
              ) : null}
              <Button variant="dangerQuiet" size="sm" onClick={() => setConfirmDiscard(true)}>
                <Trash2 aria-hidden className="size-4" />
                Discard draft
              </Button>
            </div>
          </Callout>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          <Chip tone={customised ? "success" : "neutral"}>{customised ? "Customised" : "Yuyu's design"}</Chip>
          {dirty ? <Chip tone="warning">Unsaved changes</Chip> : null}
          {!isLayout ? (
            <span className="text-caption text-ink-muted">
              {props.layoutCustomised ? "Shown inside your layout." : "Shown inside Yuyu's layout."}{" "}
              <Link href={props.layoutHref} className="font-semibold text-ink underline underline-offset-2">Edit layout</Link>
            </span>
          ) : null}
        </div>

        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" size="sm" onClick={() => setPresetsOpen(true)}>
            <Sparkles aria-hidden className="size-4" />
            Presets
          </Button>
          <Button variant="secondary" size="sm" onClick={() => fileRef.current?.click()}>
            <FileUp aria-hidden className="size-4" />
            Upload HTML
          </Button>
          <input
            ref={fileRef}
            hidden
            type="file"
            accept=".html,.htm,text/html"
            onChange={(event) => {
              void upload(event.target.files?.[0]);
              event.target.value = "";
            }}
          />
          <Button variant="secondary" size="sm" onClick={() => downloadFile(`${kind}.html`, draft.html)}>
            <Download aria-hidden className="size-4" />
            Download
          </Button>
          <Popover>
            <PopoverTrigger asChild>
              <Button variant="secondary" size="sm">
                <Braces aria-hidden className="size-4" />
                Insert value
              </Button>
            </PopoverTrigger>
            <PopoverContent align="start" className="max-h-[420px] w-[360px] overflow-y-auto p-2">
              <p className="px-2 pb-2 pt-1 text-caption text-ink-muted">Inserted where the cursor was{isLayout ? "" : " (in the subject or the HTML)"}.</p>
              <ul className="flex flex-col">
                {variables.map((variable) => (
                  <li key={variable.name}>
                    <button
                      type="button"
                      onClick={() => insert(focusTarget === "subject" && !isLayout ? `{{${variable.name}}}` : snippetFor(variable))}
                      disabled={focusTarget === "subject" && (variable.type === "html" || variable.type === "secretUrl")}
                      className="flex w-full flex-col gap-0.5 rounded-lg px-2 py-2 text-left hover:bg-subtle focus-visible:outline-2 disabled:opacity-40"
                    >
                      <span className="flex items-center gap-2">
                        <code className="font-mono text-caption text-ink">{`{{${variable.name}}}`}</code>
                        <Chip size="sm" tone={variable.type === "secretUrl" ? "warning" : "neutral"}>{TYPE_LABELS[variable.type]}</Chip>
                      </span>
                      <span className="text-caption text-ink-muted">{variable.description}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </PopoverContent>
          </Popover>
        </div>

        {!isLayout ? (
          <Field label="Subject" helperText="Plain text. Values such as {{event}} are filled in for each recipient.">
            <Input
              ref={subjectRef}
              value={draft.subject ?? ""}
              maxLength={300}
              onFocus={() => setFocusTarget("subject")}
              onChange={(event) => setDraft((value) => ({ ...value, subject: event.target.value }))}
            />
          </Field>
        ) : (
          <Field label="Brand colour" helperText="Used by {{accentColor}} in the layout and in buttons in every email.">
            <div className="flex flex-wrap items-center gap-2">
              {BRAND_SWATCHES.map((swatch) => (
                <button
                  key={swatch}
                  type="button"
                  aria-label={`Use ${swatch}`}
                  aria-pressed={draft.accentColor.toLowerCase() === swatch.toLowerCase()}
                  onClick={() => setDraft((value) => ({ ...value, accentColor: swatch }))}
                  className={cn("size-8 rounded-full border border-line focus-visible:outline-2 focus-visible:outline-offset-2", draft.accentColor.toLowerCase() === swatch.toLowerCase() && "ring-2 ring-ink ring-offset-2")}
                  style={{ backgroundColor: swatch }}
                />
              ))}
              <ColorPicker
                value={draft.accentColor}
                defaultColor={DEFAULT_TEMPLATE_ACCENT}
                onChange={(hex) => setDraft((value) => ({ ...value, accentColor: hex.toUpperCase() }))}
                trigger={<Button variant="secondary" size="sm">Custom…</Button>}
              />
              <code className="font-mono text-caption text-ink-muted">{draft.accentColor}</code>
            </div>
          </Field>
        )}

        <Field label="HTML" helperText={`${lineCount} ${lineCount === 1 ? "line" : "lines"} · ${Math.ceil(draft.html.length / 1000)} of ${EMAIL_TEMPLATE_HTML_MAX / 1000} KB. Scripts, forms, embeds and unsafe links are removed when you save.`}>
          <Textarea
            ref={codeRef}
            value={draft.html}
            rows={26}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            wrap="off"
            onFocus={() => setFocusTarget("code")}
            onChange={(event) => setDraft((value) => ({ ...value, html: event.target.value }))}
            className="min-h-[420px] whitespace-pre font-mono text-[13px] leading-5"
          />
        </Field>

        <div aria-live="polite" className="flex flex-col gap-3">
          {errors.length > 0 ? (
            <Callout tone="danger" title={`${errors.length} ${errors.length === 1 ? "error" : "errors"} to fix before saving`}>
              <IssueList issues={errors} onLine={goToLine} />
            </Callout>
          ) : null}
          {warnings.length > 0 ? (
            <Callout tone="warning" title="Worth a look">
              <IssueList issues={warnings} onLine={goToLine} />
            </Callout>
          ) : null}
          {cleaned.length > 0 ? (
            <Callout tone="info" title="Cleaned up when saved">
              <IssueList issues={cleaned} onLine={goToLine} />
            </Callout>
          ) : null}
          {errors.length === 0 && warnings.length === 0 && cleaned.length === 0 && !previewing && !previewError ? (
            <p className="flex items-center gap-2 text-caption text-ink-muted">
              <Info aria-hidden className="size-4" />
              No problems found.
            </p>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2 border-t border-line pt-4">
          <Button variant="primary" onClick={save} loading={saving} disabled={!dirty && customised ? true : errors.length > 0}>
            {customised ? "Save changes" : "Save and use"}
          </Button>
          <Button variant="secondary" onClick={sendTest} loading={testing} disabled={errors.length > 0}>
            <Send aria-hidden className="size-4" />
            Send test to me
          </Button>
          {customised ? (
            <Button variant="dangerQuiet" onClick={() => setConfirmReset(true)} className="ml-auto">
              <RotateCcw aria-hidden className="size-4" />
              {isLayout ? "Use Yuyu's layout" : "Use Yuyu's email"}
            </Button>
          ) : null}
        </div>
      </section>

      <section aria-label="Preview" className="flex min-w-0 flex-col gap-3 xl:sticky xl:top-4 xl:self-start">
        <Tabs defaultValue="design">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <TabsList aria-label="Preview format">
              <TabsTrigger value="design">Preview</TabsTrigger>
              <TabsTrigger value="text">Plain text</TabsTrigger>
            </TabsList>
            <div className="flex gap-1" role="group" aria-label="Preview width">
              <Button variant={width === "desktop" ? "secondary" : "quiet"} size="sm" aria-pressed={width === "desktop"} onClick={() => setWidth("desktop")}>
                <Monitor aria-hidden className="size-4" />
                Desktop
              </Button>
              <Button variant={width === "mobile" ? "secondary" : "quiet"} size="sm" aria-pressed={width === "mobile"} onClick={() => setWidth("mobile")}>
                <Smartphone aria-hidden className="size-4" />
                Phone
              </Button>
            </div>
          </div>
          <div className="mt-3 rounded-xl border border-line bg-canvas px-4 py-3">
            <p className="text-caption text-ink-muted">Subject</p>
            <p className="truncate text-body-ui font-semibold text-ink">{preview?.subject ?? "…"}</p>
          </div>
          {previewError ? <p role="status" className="mt-2 text-caption text-danger-fg">{previewError}</p> : null}
          {errors.length > 0 && preview ? <p className="mt-2 text-caption text-ink-muted">Showing the last version without errors.</p> : null}
          <TabsContent value="design" className="mt-3">
            {preview ? (
              <BroadcastPreviewFrame html={preview.html} width={width} dimmed={previewing || errors.length > 0} />
            ) : (
              <div className="flex h-[320px] items-center justify-center rounded-lg border border-dashed border-line text-caption text-ink-muted">
                {previewing ? "Rendering preview…" : "Fix the errors to see a preview."}
              </div>
            )}
          </TabsContent>
          <TabsContent value="text" className="mt-3">
            <pre className="max-h-[620px] overflow-auto whitespace-pre-wrap rounded-lg border border-line bg-canvas p-4 font-mono text-[13px] leading-5 text-ink">{preview?.text ?? ""}</pre>
          </TabsContent>
        </Tabs>
        <p className="text-caption text-ink-muted">Sample values are shown. Each recipient gets their own name, event and private links.</p>
      </section>
    </div>
  );
}

function IssueList({ issues, onLine }: { issues: TemplateIssue[]; onLine: (line: number) => void }) {
  return (
    <ul className="mt-1 flex list-disc flex-col gap-1.5 pl-5">
      {issues.map((issue, index) => (
        <li key={`${index}-${issue.message}`} className="text-body-ui">
          <span>
            {issue.line ? (
              <button type="button" onClick={() => onLine(issue.line!)} className="mr-1 font-mono text-caption font-semibold underline underline-offset-2">
                Line {issue.line}
              </button>
            ) : null}
            {issue.message}
          </span>
        </li>
      ))}
    </ul>
  );
}
