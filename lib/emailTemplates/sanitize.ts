import "server-only";

import sanitizeHtml from "sanitize-html";
import { Parser } from "htmlparser2";
import {
  EMAIL_LAYOUT_KIND,
  EMAIL_TEMPLATE_HTML_MAX,
  EMAIL_TEMPLATE_SUBJECT_MAX,
  emailTemplateLabel,
  requiredFor,
  variableTypes,
  type EmailTemplateId,
} from "./catalog";
import { lineAt, parseTemplate, templateReferences, type TemplateIssue, type TemplateNode, type TemplateValueType } from "./engine";

/*
 * Sanitising and checking organisation email templates
 * (docs/EMAIL_TEMPLATES.md). Uploaded HTML is reduced to markup email apps
 * render safely: no scripts, forms, frames, embeds, event handlers, external
 * stylesheets or non-http(s) links and images, and CSS without imports,
 * expressions or script URLs. Template tags survive sanitising untouched and
 * are then checked for where they appear, so a private link can only ever be
 * a whole link destination or visible text, never part of another address.
 * The same function runs when a template is saved and again before each
 * send, so a template saved under an older, looser rule is cleaned again.
 */

const ALLOWED_TAGS = [
  "html", "head", "body", "title", "meta", "style",
  "table", "thead", "tbody", "tfoot", "tr", "td", "th", "caption", "colgroup", "col",
  "div", "span", "p", "br", "hr", "h1", "h2", "h3", "h4", "h5", "h6",
  "strong", "b", "em", "i", "u", "s", "strike", "small", "big", "sub", "sup", "mark",
  "a", "img", "ul", "ol", "li", "dl", "dt", "dd", "blockquote", "pre", "code",
  "center", "font", "section", "header", "footer", "article", "main", "aside", "nav", "figure", "figcaption", "address",
];

const GLOBAL_ATTRIBUTES = ["style", "class", "id", "align", "valign", "width", "height", "bgcolor", "dir", "lang", "title", "role", "aria-label", "aria-hidden"];

const ALLOWED_ATTRIBUTES: Record<string, string[]> = {
  "*": GLOBAL_ATTRIBUTES,
  a: ["href", "target", "rel", "name"],
  img: ["src", "alt", "border"],
  table: ["border", "cellpadding", "cellspacing", "summary"],
  td: ["colspan", "rowspan", "nowrap"],
  th: ["colspan", "rowspan", "nowrap", "scope"],
  col: ["span"],
  colgroup: ["span"],
  font: ["color", "face", "size"],
  ol: ["start", "type"],
  li: ["value"],
  meta: ["charset", "name", "content"],
};

/** Safe <meta name> values; anything else (refresh, CSP, redirects) is dropped. */
const META_NAMES = new Set(["viewport", "color-scheme", "supported-color-schemes", "x-apple-disable-message-reformatting", "format-detection"]);

const DANGEROUS_CSS = /expression\s*\(|javascript\s*:|vbscript\s*:|-moz-binding|behaviou?r\s*:|@import|@charset|@namespace/i;

/** Clean one CSS text (a stylesheet or a style attribute). Returns what was removed, for the editor. */
export function cleanCss(css: string): { css: string; removed: boolean } {
  let removed = false;
  let out = css.replace(/@(import|charset|namespace)\b[^;{}]*;?/gi, () => {
    removed = true;
    return "";
  });
  // Images in CSS: absolute http(s) only.
  out = out.replace(/url\(\s*(['"]?)([^'")]*)\1\s*\)/gi, (match, _quote: string, value: string) => {
    if (/^https?:\/\//i.test(value.trim()) && !/[\\\s]/.test(value.trim())) return match;
    removed = true;
    return "none";
  });
  // Any declaration still carrying a script-capable construct is dropped whole.
  out = out.replace(/[^;{}]*(?:expression\s*\(|javascript\s*:|vbscript\s*:|-moz-binding|behaviou?r\s*:)[^;{}]*;?/gi, () => {
    removed = true;
    return "";
  });
  // A backslash escape could spell any of the above; email CSS never needs one.
  if (out.includes("\\")) {
    removed = true;
    out = out.replace(/\\/g, "");
  }
  if (DANGEROUS_CSS.test(out)) {
    removed = true;
    out = "";
  }
  return { css: out, removed };
}

const TAG_TOKEN = /\{\{\{?[^{}]{0,80}\}?\}\}/g;
const TOKEN_PREFIX = "yytpl";
const TOKEN_SUFFIX = "xx";
const TOKEN_PATTERN = new RegExp(`${TOKEN_PREFIX}(\\d+)${TOKEN_SUFFIX}`, "g");
const WHOLE_TOKEN = new RegExp(`^${TOKEN_PREFIX}\\d+${TOKEN_SUFFIX}$`);

type Notes = Map<string, number>;

function note(notes: Notes, message: string) {
  notes.set(message, (notes.get(message) ?? 0) + 1);
}

function safeLinkValue(value: string, schemes: RegExp): boolean {
  const trimmed = value.trim();
  return WHOLE_TOKEN.test(trimmed) || schemes.test(trimmed) || trimmed.startsWith("#");
}

/** List what sanitising is about to remove, so the editor can say so. */
function scanRemovals(html: string, notes: Notes) {
  const allowed = new Set(ALLOWED_TAGS);
  const parser = new Parser(
    {
      onopentag(name, attributes) {
        if (!allowed.has(name)) {
          note(notes, `Removed <${name}> (not supported in email or not allowed)`);
          return;
        }
        const permitted = new Set([...GLOBAL_ATTRIBUTES, ...(ALLOWED_ATTRIBUTES[name] ?? [])]);
        for (const [attribute, value] of Object.entries(attributes)) {
          if (attribute.startsWith("on")) note(notes, `Removed event handler attributes such as ${attribute}`);
          else if (!permitted.has(attribute)) note(notes, `Removed the ${attribute} attribute from <${name}>`);
          else if (attribute === "href" && !safeLinkValue(value, /^(https?:|mailto:|tel:)/i)) note(notes, "Removed links that are not absolute http(s), mailto or tel addresses");
          else if (attribute === "src" && !safeLinkValue(value, /^https?:\/\//i)) note(notes, "Removed images that are not absolute http(s) addresses (embedded and relative images do not work in email)");
        }
        if (name === "meta" && !(attributes.charset || META_NAMES.has((attributes.name ?? "").toLowerCase()))) note(notes, "Removed a <meta> tag that is not allowed");
      },
      oncomment(data) {
        note(notes, /\[if\s/i.test(data) ? "Removed HTML comments, including Outlook conditional comments" : "Removed HTML comments");
      },
    },
    { decodeEntities: true, lowerCaseTags: true, lowerCaseAttributeNames: true },
  );
  parser.write(html);
  parser.end();
}

/**
 * Sanitise a template's HTML, keeping its template tags. Returns the clean
 * source and notes on what was removed.
 */
export function sanitizeEmailTemplateHtml(source: string): { html: string; cleaned: string[] } {
  const notes: Notes = new Map();
  const tokens: string[] = [];
  const protectedHtml = source
    .replace(/\r\n?/g, "\n")
    .replace(TAG_TOKEN, (tag) => {
      tokens.push(tag);
      return `${TOKEN_PREFIX}${tokens.length - 1}${TOKEN_SUFFIX}`;
    })
    // Stylesheets are kept as written, so clean them before the sanitiser sees them.
    .replace(/(<style\b[^<>]*>)([\s\S]*?)(<\/style\s*>)/gi, (_match, open: string, css: string, close: string) => {
      const clean = cleanCss(css);
      if (clean.removed) note(notes, "Removed unsafe CSS (imports, scripts or non-http(s) images)");
      return `${open}${clean.css}${close}`;
    });

  scanRemovals(protectedHtml, notes);

  let clean = sanitizeHtml(protectedHtml, {
    allowedTags: ALLOWED_TAGS,
    allowedAttributes: ALLOWED_ATTRIBUTES,
    allowVulnerableTags: true,
    allowedSchemes: ["http", "https", "mailto", "tel"],
    allowedSchemesByTag: { img: ["http", "https"] },
    allowProtocolRelative: false,
    // Style attributes are cleaned by `transformTags` below; keep them whole.
    parseStyleAttributes: false,
    transformTags: {
      "*": (tagName, attribs) => {
        const next: Record<string, string> = { ...attribs };
        if (typeof next.style === "string") {
          const cleaned = cleanCss(next.style);
          if (cleaned.removed) note(notes, "Removed unsafe CSS (imports, scripts or non-http(s) images)");
          if (cleaned.css.trim()) next.style = cleaned.css.trim();
          else delete next.style;
        }
        if (typeof next.href === "string" && !safeLinkValue(next.href, /^(https?:|mailto:|tel:)/i)) delete next.href;
        if (typeof next.src === "string" && !safeLinkValue(next.src, /^https?:\/\//i)) delete next.src;
        if (tagName === "meta" && !(next.charset || META_NAMES.has((next.name ?? "").toLowerCase()))) return { tagName, attribs: {} };
        if (tagName === "a" && next.target === "_blank") next.rel = "noopener noreferrer";
        return { tagName, attribs: next };
      },
    },
    // A <meta> stripped of its attributes above (refresh, CSP, anything not listed) is dropped.
    exclusiveFilter: (frame) => frame.tag === "meta" && Object.keys(frame.attribs).length === 0,
  });

  // A stylesheet the parser read differently is cleaned once more as output.
  clean = clean.replace(/(<style\b[^<>]*>)([\s\S]*?)(<\/style\s*>)/gi, (_match, open: string, css: string, close: string) => `${open}${cleanCss(css).css}${close}`);
  const html = clean.replace(TOKEN_PATTERN, (match, index: string) => tokens[Number(index)] ?? match).trim();
  const cleaned = [...notes.entries()].map(([message, count]) => (count > 1 ? `${message} (${count}×)` : message));
  return { html, cleaned };
}

/** True when the HTML is a whole email document rather than content for the layout. */
export function isFullEmailDocument(html: string): boolean {
  return /<(html|body)\b/i.test(html);
}

type Placement = { name: string; tag: string; attribute: string | null; whole: boolean; inStyle: boolean; inTitle: boolean };

/**
 * Where each value ends up in the HTML: text, or which attribute and whether
 * it is the attribute's whole value. Both branches of every condition are
 * checked.
 */
function placements(nodes: TemplateNode[]): { placements: Placement[]; inAttributeNames: string[] } {
  const names: string[] = [];
  const flatten = (list: TemplateNode[]): string =>
    list
      .map((node) => {
        if (node.type === "text") return node.value;
        if (node.type === "var") {
          names.push(node.name);
          return `yyvar${names.length - 1}xx`;
        }
        return `${flatten(node.then)}${flatten(node.else)}`;
      })
      .join("");
  const probe = flatten(nodes);
  const found: Placement[] = [];
  const inAttributeNames: string[] = [];
  const stack: string[] = [];
  const marker = /yyvar(\d+)xx/g;
  const parser = new Parser(
    {
      onopentag(name, attributes) {
        stack.push(name);
        for (const [attribute, value] of Object.entries(attributes)) {
          for (const match of attribute.matchAll(marker)) inAttributeNames.push(names[Number(match[1])]!);
          const matches = [...value.matchAll(marker)];
          for (const match of matches) {
            found.push({ name: names[Number(match[1])]!, tag: name, attribute, whole: value.trim() === match[0], inStyle: false, inTitle: false });
          }
        }
        for (const match of name.matchAll(marker)) inAttributeNames.push(names[Number(match[1])]!);
      },
      onclosetag() {
        stack.pop();
      },
      ontext(text) {
        const tag = stack[stack.length - 1] ?? "";
        for (const match of text.matchAll(marker)) {
          found.push({ name: names[Number(match[1])]!, tag, attribute: null, whole: false, inStyle: stack.includes("style"), inTitle: stack.includes("title") });
        }
      },
    },
    { decodeEntities: false, lowerCaseTags: true, lowerCaseAttributeNames: true },
  );
  parser.write(probe);
  parser.end();
  return { placements: found, inAttributeNames };
}

function placementError(placement: Placement, type: TemplateValueType): string | null {
  const where = placement.attribute ? `the ${placement.attribute} attribute of <${placement.tag}>` : placement.inStyle ? "a <style> block" : placement.inTitle ? "the <title>" : "text";
  const value = `{{${placement.name}}}`;
  if (placement.attribute) {
    const attribute = placement.attribute;
    if (type === "html") return `${value} is a block of content and can only be placed between tags, not in ${where}.`;
    if (type === "flag") return `${value} is a yes/no switch: use it as {{#if ${placement.name}}}, not as a value.`;
    if (type === "color") return attribute === "style" || attribute === "bgcolor" || attribute === "color" ? null : `${value} is a colour; use it in a style, bgcolor or color attribute, not ${where}.`;
    if (type === "url" || type === "secretUrl") {
      if (attribute !== "href") return `${value} is a link; use it as a link destination (href="${value}") or as text, not in ${where}.`;
      if (!placement.whole) return `${value} must be the whole link destination (href="${value}"); it cannot be combined with other text or addresses.`;
      return null;
    }
    if (type === "imageUrl") {
      if (attribute !== "src" && attribute !== "href") return `${value} is an image address; use it as src="${value}", not in ${where}.`;
      if (!placement.whole) return `${value} must be the whole image address (src="${value}").`;
      return null;
    }
    // Plain text: readable attributes only, never anything that is a URL or styling.
    if (["href", "src", "style", "bgcolor", "color", "background", "class", "id", "width", "height"].includes(attribute)) {
      return `${value} is text and cannot be used in ${where}.`;
    }
    return null;
  }
  if (placement.inStyle) return type === "color" ? null : `${value} cannot be used inside a <style> block (only colour values can).`;
  if (placement.inTitle && (type === "html" || type === "secretUrl")) return `${value} cannot be used in the <title>.`;
  if (type === "flag") return `${value} is a yes/no switch: use it as {{#if ${placement.name}}}, not as a value.`;
  if (type === "imageUrl") return null;
  return null;
}

export type TemplateCheck = {
  /** The sanitised source, as it would be saved. */
  html: string;
  subject: string | null;
  issues: TemplateIssue[];
  /** A whole HTML document (not wrapped in the layout). */
  fullDocument: boolean;
  ok: boolean;
};

function referenceIssues(id: EmailTemplateId, source: string, nodes: TemplateNode[], issues: TemplateIssue[], context: "body" | "subject") {
  const types = variableTypes(id);
  for (const [name, use] of templateReferences(nodes)) {
    const type = types[name];
    const line = context === "body" ? lineAt(source, use.offset) : undefined;
    const where = context === "subject" ? " in the subject" : "";
    if (!type) {
      issues.push({ severity: "error", message: `{{${name}}}${where} is not available in “${emailTemplateLabel(id)}”. Pick a value from the list of variables.`, line });
      continue;
    }
    if (use.asValue && type === "flag" && context === "subject") issues.push({ severity: "error", message: `{{${name}}} is a yes/no switch: use it as {{#if ${name}}}.` });
    if (context === "subject" && use.asValue && (type === "html" || type === "secretUrl")) {
      issues.push({ severity: "error", message: type === "html" ? `{{${name}}} is a block of content and cannot be used in the subject.` : `{{${name}}} is a private link and cannot be used in the subject.` });
    }
  }
}

/** Check a subject template. */
export function checkEmailSubject(id: EmailTemplateId, subject: string): TemplateIssue[] {
  const issues: TemplateIssue[] = [];
  if (!subject.trim()) issues.push({ severity: "error", message: "The subject cannot be empty." });
  if (subject.length > EMAIL_TEMPLATE_SUBJECT_MAX) issues.push({ severity: "error", message: `The subject is longer than ${EMAIL_TEMPLATE_SUBJECT_MAX} characters.` });
  if (/<[a-z!/]/i.test(subject)) issues.push({ severity: "warning", message: "Subjects are plain text: HTML tags in the subject are shown as typed." });
  const parsed = parseTemplate(subject);
  issues.push(...parsed.errors.map((error) => ({ ...error, message: `Subject: ${error.message}`, line: undefined })));
  referenceIssues(id, subject, parsed.nodes, issues, "subject");
  return issues;
}

/**
 * Sanitise and check a template (and its subject, for a content kind).
 * `ok` is false when any issue is an error; warnings and cleaned notes do
 * not stop a save.
 */
export function checkEmailTemplate(id: EmailTemplateId, source: string, subject: string | null): TemplateCheck {
  const issues: TemplateIssue[] = [];
  if (source.length > EMAIL_TEMPLATE_HTML_MAX) {
    issues.push({ severity: "error", message: `The HTML is ${Math.ceil(source.length / 1000)} KB; the limit is ${EMAIL_TEMPLATE_HTML_MAX / 1000} KB. Gmail cuts off longer emails.` });
    return { html: "", subject, issues, fullDocument: false, ok: false };
  }
  // Syntax and names are reported against the source as written, so line numbers match the editor.
  const original = parseTemplate(source);
  issues.push(...original.errors);
  referenceIssues(id, source, original.nodes, issues, "body");

  const { html, cleaned } = sanitizeEmailTemplateHtml(source);
  issues.push(...cleaned.map((message) => ({ severity: "cleaned" as const, message })));
  if (!html.replace(/<[^<>]*>/g, "").trim() && !/<img\b/i.test(html)) {
    issues.push({ severity: "error", message: "The template is empty after cleaning. Add some content." });
  }

  const parsed = parseTemplate(html);
  // A sanitiser change can only remove markup; report tags it broke apart once.
  if (original.errors.length === 0) issues.push(...parsed.errors.map((error) => ({ ...error, message: `After cleaning: ${error.message}` })));
  const types = variableTypes(id);
  const references = templateReferences(parsed.nodes);
  for (const name of requiredFor(id)) {
    if (!references.has(name)) {
      issues.push({
        severity: "error",
        message: id === EMAIL_LAYOUT_KIND
          ? "The layout must include {{content}} where each email's content goes."
          : `This email must include {{${name}}}: it is the reason the email is sent.`,
      });
    }
  }
  const { placements: found, inAttributeNames } = placements(parsed.nodes);
  for (const name of new Set(inAttributeNames)) {
    issues.push({ severity: "error", message: `{{${name}}} cannot be used as a tag or attribute name. Wrap the whole element in {{#if}} instead.` });
  }
  const reported = new Set<string>();
  for (const placement of found) {
    const type = types[placement.name];
    if (!type) continue;
    const message = placementError(placement, type);
    if (message && !reported.has(message)) {
      reported.add(message);
      issues.push({ severity: "error", message });
    }
  }

  const fullDocument = isFullEmailDocument(html);
  if (fullDocument && id !== EMAIL_LAYOUT_KIND) {
    issues.push({ severity: "warning", message: "This is a complete HTML email (it has <html> or <body>), so it is sent as it is, without your layout." });
  }
  if (id === EMAIL_LAYOUT_KIND && !fullDocument) {
    issues.push({ severity: "warning", message: "The layout has no <html> or <body>; Yuyu will add a plain page around it." });
  }
  if (/<img\b(?![^<>]*\balt=)[^<>]*>/i.test(html)) {
    issues.push({ severity: "warning", message: "Some images have no alt text. Many email apps block images until the reader allows them; alt text is shown instead." });
  }

  if (subject !== null) issues.push(...checkEmailSubject(id, subject));
  return { html, subject, issues, fullDocument, ok: !issues.some((issue) => issue.severity === "error") };
}
