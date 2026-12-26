import "server-only";

import { createHash } from "node:crypto";
import { EMAIL_LAYOUT_KIND, emailTemplateKind, offersUnsubscribe, variableTypes, type EmailTemplateKindId } from "./catalog";
import {
  DEFAULT_TEMPLATE_ACCENT,
  emailHtmlToText,
  isTemplateColor,
  parseTemplate,
  readableTextOn,
  renderTemplate,
  renderTemplateValue,
  templateHeaderText,
  templateHttpUrl,
  type TemplateNode,
  type TemplateValue,
} from "./engine";
import { standardContentPreset, standardLayoutPreset } from "./presets";
import { checkEmailTemplate, isFullEmailDocument, verifyRenderedEmail } from "./sanitize";

/*
 * Turning an organisation's templates into the message a recipient gets
 * (docs/EMAIL_TEMPLATES.md). Templates are sanitised and checked again
 * here, so a template that no longer passes (or never did) is never sent:
 * `composeTemplatedEmail` returns null and the sender keeps Yuyu's built-in
 * email.
 */

export type ComposedEmail = { subject: string; html: string; text: string };

export type PreparedTemplate = { nodes: TemplateNode[]; fullDocument: boolean };

/**
 * Checked templates, by kind and source digest: a broadcast-sized run of one
 * kind checks its template once per process, not once per recipient. Bounded,
 * oldest first out. A changed template has a new digest, so nothing is stale.
 */
const PREPARED_CACHE_LIMIT = 200;
const prepared = new Map<string, PreparedTemplate | null>();

/** Sanitise, check and parse one stored template; null when it does not pass. */
export function prepareTemplate(id: EmailTemplateKindId | typeof EMAIL_LAYOUT_KIND, source: string): PreparedTemplate | null {
  const key = `${id}:${createHash("sha256").update(source).digest("hex")}`;
  if (prepared.has(key)) return prepared.get(key)!;
  const check = checkEmailTemplate(id, source, null);
  const parsed = check.ok ? parseTemplate(check.html) : null;
  const result = parsed && parsed.errors.length === 0 ? { nodes: parsed.nodes, fullDocument: check.fullDocument } : null;
  prepared.set(key, result);
  if (prepared.size > PREPARED_CACHE_LIMIT) prepared.delete(prepared.keys().next().value!);
  return result;
}

function prepareSubject(source: string): TemplateNode[] | null {
  const parsed = parseTemplate(source);
  return parsed.errors.length > 0 ? null : parsed.nodes;
}

/** Values the layout gets besides the content, from the organisation and the instance. */
export type LayoutContext = {
  organisation: string;
  organisationUrl: string;
  organisationLogoUrl: string | null;
  platformName: string;
  platformHeader: string;
  platformFooter: string;
  accentColor: string | null;
};

export type ComposeInput = {
  kind: EmailTemplateKindId;
  /** The organisation's content template, or null for Yuyu's standard wording. */
  content: { html: string; subject: string | null } | null;
  /** The organisation's layout, or null for Yuyu's standard frame. */
  layout: { html: string } | null;
  context: LayoutContext;
  /** The kind's own values (the common ones are filled from `context`). */
  values: Record<string, TemplateValue>;
};

function ensureDocument(html: string, subject: string): string {
  const trimmed = html.trim();
  if (/<(html|body)\b/i.test(trimmed)) return /^<!doctype/i.test(trimmed) ? trimmed : `<!DOCTYPE html>\n${trimmed}`;
  const safeSubject = subject.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);
  return `<!DOCTYPE html>\n<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${safeSubject}</title></head><body style="margin: 0; padding: 20px; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">${trimmed}</body></html>`;
}

/** True when a rendered value is non-empty and appears in the rendered HTML. */
function writtenIn(html: string, written: string): boolean {
  return written.trim().length > 0 && html.includes(written);
}

/**
 * Build the email from templates. Null when a template fails its checks or
 * renders to nothing: the caller then sends the built-in email.
 */
export function composeTemplatedEmail(input: ComposeInput): ComposedEmail | null {
  const kind = emailTemplateKind(input.kind);
  const accent = input.context.accentColor && isTemplateColor(input.context.accentColor) ? input.context.accentColor : DEFAULT_TEMPLATE_ACCENT;
  const common: Record<string, TemplateValue> = {
    organisation: input.context.organisation,
    organisationUrl: input.context.organisationUrl,
    platformName: input.context.platformName,
    accentColor: accent,
    accentTextColor: readableTextOn(accent),
  };
  // The organisation's own values always win over a kind's (or a preview's sample) values.
  const values = { ...input.values, ...common };
  // The link an email exists to deliver must be there; without it, send Yuyu's own.
  for (const name of kind.required) {
    if (typeof values[name] !== "string" || !String(values[name]).trim()) return null;
  }

  const contentSource = input.content?.html ?? standardContentPreset(input.kind).html;
  const content = prepareTemplate(input.kind, contentSource);
  if (!content) return null;
  const subjectNodes = prepareSubject(input.content?.subject ?? kind.defaultSubject);
  if (!subjectNodes) return null;
  const types = variableTypes(input.kind);
  const subject = templateHeaderText(renderTemplate(subjectNodes, values, types, "text")) || templateHeaderText(String(values.event ?? values.group ?? ""));
  if (!subject) return null;

  const contentHtml = renderTemplate(content.nodes, values, types, "html");
  if (!contentHtml.replace(/<[^<>]*>/g, "").trim()) return null;
  // The template check already requires each required value to be shown; this
  // confirms it on the rendered email too (a link that is not a valid address
  // renders as nothing), so the email never goes out without it.
  if (!kind.required.every((name) => writtenIn(contentHtml, renderTemplateValue(values[name], types[name], "html")))) return null;

  let html: string;
  if (content.fullDocument) {
    html = ensureDocument(contentHtml, subject);
  } else {
    const layout = prepareTemplate(EMAIL_LAYOUT_KIND, input.layout?.html ?? standardLayoutPreset().html);
    if (!layout) return null;
    const layoutHtml = renderTemplate(
      layout.nodes,
      {
        ...common,
        content: contentHtml,
        subject,
        organisationLogoUrl: input.context.organisationLogoUrl ?? "",
        platformHeader: input.context.platformHeader,
        platformFooter: input.context.platformFooter,
        // Only emails people can unsubscribe from have one (docs/EMAIL_PREFERENCES.md).
        unsubscribeUrl: offersUnsubscribe(input.kind) && typeof values.unsubscribeUrl === "string" ? values.unsubscribeUrl : "",
      },
      variableTypes(EMAIL_LAYOUT_KIND),
      "html",
    );
    if (!writtenIn(layoutHtml, renderTemplateValue(contentHtml, "html", "html"))) return null;
    html = ensureDocument(layoutHtml, subject);
  }
  // Last line of defence: sanitise the output again and make sure every private
  // link is only ever a whole link or visible text.
  const secrets = Object.entries(types)
    .filter(([, type]) => type === "secretUrl")
    .map(([name]) => (typeof values[name] === "string" ? templateHttpUrl(values[name] as string) : null))
    .filter((url): url is string => Boolean(url));
  // Yuyu's own blocks (children's tickets, passes) carry private links too.
  for (const [name, type] of Object.entries(types)) {
    const block = values[name];
    if (type !== "html" || typeof block !== "string") continue;
    for (const match of block.matchAll(/href="([^"]+)"/g)) {
      const url = templateHttpUrl(match[1]!.replace(/&amp;/g, "&"));
      if (url) secrets.push(url);
    }
  }
  const verified = verifyRenderedEmail(html, secrets);
  if (!verified) return null;
  html = ensureDocument(verified, subject);
  const body = emailHtmlToText(content.fullDocument ? html : contentHtml);
  const text = `${body}\n\n—\n${input.context.organisation}`;
  return { subject, html, text };
}

/** True when the HTML would be sent as a whole document (not wrapped in the layout). */
export { isFullEmailDocument };
