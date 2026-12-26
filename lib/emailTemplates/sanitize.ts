import "server-only";

import { randomBytes } from "node:crypto";
import sanitizeHtml from "sanitize-html";
import { Parser } from "htmlparser2";
import { EMAIL_ALLOWED_TAGS, EMAIL_GLOBAL_ATTRIBUTES, EMAIL_META_NAMES, EMAIL_TAG_ATTRIBUTES } from "./allowlist";
import {
  EMAIL_LAYOUT_KIND,
  EMAIL_TEMPLATE_HTML_MAX,
  EMAIL_TEMPLATE_SUBJECT_MAX,
  emailTemplateLabel,
  offersUnsubscribe,
  requiredFor,
  variableTypes,
  type EmailTemplateId,
} from "./catalog";
import { lineIndex, MAX_TEMPLATE_ERRORS, parseTemplate, shownWheneverSet, templateReferences, type TemplateIssue, type TemplateNode, type TemplateValueType } from "./engine";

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

const ALLOWED_TAGS = [...EMAIL_ALLOWED_TAGS];

const GLOBAL_ATTRIBUTES = [...EMAIL_GLOBAL_ATTRIBUTES];

const ALLOWED_ATTRIBUTES: Record<string, string[]> = {
  "*": GLOBAL_ATTRIBUTES,
  ...Object.fromEntries(Object.entries(EMAIL_TAG_ATTRIBUTES).map(([tag, attributes]) => [tag, [...attributes]])),
};

/** Safe <meta name> values; anything else (refresh, CSP, redirects) is dropped. */
const META_NAMES = new Set(EMAIL_META_NAMES);

/** Anything that could run script, load another stylesheet or bind behaviour. */
const SCRIPT_CSS = /expression\s*\(|javascript\s*:|vbscript\s*:|-moz-binding|behaviou?r\s*:|@import|@charset|@namespace|image-set\s*\(|(?:^|[^-\w])image\s*\(/i;

/** CSS without comments (linear; an unclosed comment ends the text, as in a browser). */
function stripCssComments(css: string): string {
  let out = "";
  let index = 0;
  for (;;) {
    const start = css.indexOf("/*", index);
    if (start === -1) return out + css.slice(index);
    out += css.slice(index, start);
    const end = css.indexOf("*/", start + 2);
    if (end === -1) return out;
    index = end + 2;
  }
}

/** Every url(...) in one declaration is an absolute http(s) address without quotes tricks. */
function urlsSafe(declaration: string): boolean {
  const lower = declaration.toLowerCase();
  let index = 0;
  for (;;) {
    const start = lower.indexOf("url(", index);
    if (start === -1) return true;
    const end = declaration.indexOf(")", start + 4);
    if (end === -1) return false;
    const value = declaration.slice(start + 4, end).trim().replace(/^(['"])(.*)\1$/, "$2");
    if (!/^https?:\/\/[^\s'"()<>\\]+$/i.test(value)) return false;
    index = end + 1;
  }
}

/** Split declarations on ";" outside brackets and quotes (a data URL's ";" stays inside its url()). */
function splitDeclarations(css: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = "";
  let start = 0;
  for (let index = 0; index < css.length; index += 1) {
    const char = css[index]!;
    if (quote) {
      if (char === quote) quote = "";
    } else if (char === '"' || char === "'") quote = char;
    else if (char === "(") depth += 1;
    else if (char === ")") depth = Math.max(0, depth - 1);
    else if (char === ";" && depth === 0) {
      parts.push(css.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(css.slice(start));
  return parts;
}

/**
 * Clean CSS declarations (a style attribute or one rule's body). Comments and
 * backslash escapes go first, so neither can spell a forbidden word or URL;
 * then each declaration carrying script, an import or a non-http(s) image is
 * dropped whole. Linear in the input length.
 */
export function cleanCss(css: string): { css: string; removed: boolean } {
  let removed = false;
  let text = stripCssComments(css);
  if (text.includes("\\")) {
    removed = true;
    text = text.replace(/\\/g, "");
  }
  const kept: string[] = [];
  for (const part of splitDeclarations(text)) {
    const declaration = part.trim();
    if (!declaration) continue;
    if (SCRIPT_CSS.test(declaration) || !urlsSafe(declaration) || /[{}<>]/.test(declaration)) {
      removed = true;
      continue;
    }
    kept.push(declaration);
  }
  return { css: kept.join("; "), removed };
}

const AT_RULE_BLOCKS = /^@(media|supports)\b/i;
/** Attribute selectors on link attributes could reveal a private link through background images. */
const LINK_ATTRIBUTE_SELECTOR = /\[\s*(?:[\w*-]*\|)?\s*(?:href|src)\b/i;

/**
 * Clean a stylesheet (`<style>` content): rules and @media/@supports blocks
 * are kept with their declarations cleaned; @font-face (which can reveal
 * text through unicode-range), @import and every other at-rule, and rules
 * selecting on href or src, are dropped. A single linear scan.
 */
export function cleanStylesheet(css: string, depth = 0): { css: string; removed: boolean } {
  let removed = false;
  let source = stripCssComments(css);
  if (source.includes("\\")) {
    removed = true;
    source = source.replace(/\\/g, "");
  }
  let out = "";
  let index = 0;
  while (index < source.length) {
    const open = source.indexOf("{", index);
    if (open === -1) {
      if (source.slice(index).trim()) removed = true;
      break;
    }
    let level = 1;
    let cursor = open + 1;
    while (cursor < source.length && level > 0) {
      const char = source.charCodeAt(cursor);
      if (char === 123) level += 1;
      else if (char === 125) level -= 1;
      cursor += 1;
    }
    if (level > 0) {
      removed = true;
      break;
    }
    const preludeParts = source.slice(index, open).split(";");
    const selector = preludeParts.pop()!.trim();
    if (preludeParts.some((part) => part.trim())) removed = true;
    const body = source.slice(open + 1, cursor - 1);
    index = cursor;
    if (AT_RULE_BLOCKS.test(selector) && depth < 2 && !LINK_ATTRIBUTE_SELECTOR.test(selector)) {
      const inner = cleanStylesheet(body, depth + 1);
      if (inner.removed) removed = true;
      if (!/[<>]/.test(selector)) out += `${selector} { ${inner.css} }\n`;
      continue;
    }
    if (!selector || selector.startsWith("@") || LINK_ATTRIBUTE_SELECTOR.test(selector) || /[<>]/.test(selector)) {
      removed = true;
      continue;
    }
    const declarations = cleanCss(body);
    if (declarations.removed) removed = true;
    out += `${selector} { ${declarations.css} }\n`;
  }
  if (SCRIPT_CSS.test(out)) return { css: "", removed: true };
  return { css: out.trim(), removed };
}

/**
 * Apply `clean` to the text of every <style> element, scanning once. An
 * unclosed <style> runs to the end of the document, as a browser reads it,
 * and is closed.
 */
function mapStyleBlocks(html: string, clean: (css: string) => string): string {
  const lower = html.toLowerCase();
  let out = "";
  let index = 0;
  for (;;) {
    let start = lower.indexOf("<style", index);
    while (start !== -1 && !/[\s>/]/.test(lower.charAt(start + 6))) start = lower.indexOf("<style", start + 6);
    if (start === -1) return out + html.slice(index);
    const tagEnd = lower.indexOf(">", start);
    if (tagEnd === -1) return out + html.slice(index);
    out += html.slice(index, tagEnd + 1);
    const close = lower.indexOf("</style", tagEnd + 1);
    if (close === -1) return `${out}${clean(html.slice(tagEnd + 1))}</style>`;
    out += clean(html.slice(tagEnd + 1, close));
    index = close;
  }
}

const TAG_TOKEN = /\{\{\{?[^{}]{0,80}\}?\}\}/g;

/** Inert stand-ins for template tags while sanitising; random per call, so a template can't forge one. */
function tokenScheme() {
  const prefix = `yt${randomBytes(6).toString("hex")}n`;
  return {
    make: (index: number) => `${prefix}${index}z`,
    pattern: new RegExp(`${prefix}(\\d+)z`, "g"),
    whole: new RegExp(`^${prefix}\\d+z$`),
  };
}

type Notes = Map<string, number>;

function note(notes: Notes, message: string) {
  notes.set(message, (notes.get(message) ?? 0) + 1);
}

function safeLinkValue(value: string, schemes: RegExp, whole: RegExp): boolean {
  const trimmed = value.trim();
  return whole.test(trimmed) || schemes.test(trimmed) || trimmed.startsWith("#");
}

/** List what sanitising is about to remove, so the editor can say so. */
function scanRemovals(html: string, notes: Notes, whole: RegExp) {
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
          else if (attribute === "href" && !safeLinkValue(value, /^(https?:|mailto:|tel:)/i, whole)) note(notes, "Removed links that are not absolute http(s), mailto or tel addresses");
          else if (attribute === "src" && !safeLinkValue(value, /^https?:\/\//i, whole)) note(notes, "Removed images that are not absolute http(s) addresses (embedded and relative images do not work in email)");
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
  const scheme = tokenScheme();
  const tokenised = source.replace(/\r\n?/g, "\n").replace(TAG_TOKEN, (tag) => {
    tokens.push(tag);
    return scheme.make(tokens.length - 1);
  });
  // Stylesheets are kept as written, so clean them before the sanitiser sees them.
  const protectedHtml = mapStyleBlocks(tokenised, (css) => {
    const clean = cleanStylesheet(css);
    if (clean.removed) note(notes, "Removed unsafe CSS (imports, fonts, scripts, link selectors or non-http(s) images)");
    return clean.css;
  });

  scanRemovals(protectedHtml, notes, scheme.whole);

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
          if (cleaned.removed) note(notes, "Removed unsafe CSS (imports, fonts, scripts, link selectors or non-http(s) images)");
          if (cleaned.css.trim()) next.style = cleaned.css.trim();
          else delete next.style;
        }
        if (typeof next.href === "string" && !safeLinkValue(next.href, /^(https?:|mailto:|tel:)/i, scheme.whole)) delete next.href;
        if (typeof next.src === "string" && !safeLinkValue(next.src, /^https?:\/\//i, scheme.whole)) delete next.src;
        if (tagName === "meta" && !(next.charset || META_NAMES.has((next.name ?? "").toLowerCase()))) return { tagName, attribs: {} };
        if (tagName === "a" && next.target === "_blank") next.rel = "noopener noreferrer";
        return { tagName, attribs: next };
      },
    },
    // A <meta> stripped of its attributes above (refresh, CSP, anything not listed) is dropped.
    exclusiveFilter: (frame) => frame.tag === "meta" && Object.keys(frame.attribs).length === 0,
  });

  // A stylesheet the parser read differently is cleaned once more as output.
  clean = mapStyleBlocks(clean, (css) => cleanStylesheet(css).css);
  const html = clean.replace(scheme.pattern, (match, index: string) => tokens[Number(index)] ?? match).trim();
  const cleaned = [...notes.entries()].map(([message, count]) => (count > 1 ? `${message} (${count}×)` : message));
  return { html, cleaned };
}

/** True when the HTML is a whole email document rather than content for the layout. */
export function isFullEmailDocument(html: string): boolean {
  return /<(html|body)\b/i.test(html);
}

type VarNode = Extract<TemplateNode, { type: "var" }>;

type Placement = { name: string; node: VarNode; tag: string; attribute: string | null; whole: boolean; inStyle: boolean; inTitle: boolean };

/**
 * Where each value ends up in the HTML: text, or which attribute and whether
 * it is the attribute's whole value. Both branches of every condition are
 * checked. Each condition's tags ({{#if}}, {{else}}, {{/if}}) are marked too:
 * they must sit in plain text, because a condition that starts inside a tag
 * or a <style>/<title> and ends outside it would render, with one branch
 * left out, as different markup from the one checked here.
 */
function placements(nodes: TemplateNode[]): { placements: Placement[]; inAttributeNames: string[]; misplacedConditions: string[] } {
  const prefix = `yv${randomBytes(6).toString("hex")}`;
  const vars: VarNode[] = [];
  const conditions: string[] = [];
  const flatten = (list: TemplateNode[]): string =>
    list
      .map((node) => {
        if (node.type === "text") return node.value;
        if (node.type === "var") {
          vars.push(node);
          return `${prefix}v${vars.length - 1}z`;
        }
        conditions.push(`${node.negate ? "#unless" : "#if"} ${node.name}`);
        const mark = `${prefix}c${conditions.length - 1}z`;
        return `${mark}${flatten(node.then)}${mark}${flatten(node.else)}${mark}`;
      })
      .join("");
  const probe = flatten(nodes);
  const found: Placement[] = [];
  const inAttributeNames: string[] = [];
  const misplaced = new Set<string>();
  const stack: string[] = [];
  const marker = new RegExp(`${prefix}([vc])(\\d+)z`, "g");
  const wholeValue = new RegExp(`^${prefix}v\\d+z$`);
  const visit = (text: string, onValue: (node: VarNode) => void) => {
    for (const match of text.matchAll(marker)) {
      if (match[1] === "c") misplaced.add(conditions[Number(match[2])]!);
      else onValue(vars[Number(match[2])]!);
    }
  };
  const parser = new Parser(
    {
      onopentag(name, attributes) {
        stack.push(name);
        for (const [attribute, value] of Object.entries(attributes)) {
          visit(attribute, (variable) => inAttributeNames.push(variable.name));
          const whole = wholeValue.test(value.trim());
          visit(value, (variable) => found.push({ name: variable.name, node: variable, tag: name, attribute, whole, inStyle: false, inTitle: false }));
        }
        visit(name, (variable) => inAttributeNames.push(variable.name));
      },
      onclosetag() {
        stack.pop();
      },
      ontext(text) {
        const tag = stack[stack.length - 1] ?? "";
        const inStyle = stack.includes("style");
        const inTitle = stack.includes("title");
        for (const match of text.matchAll(marker)) {
          if (match[1] === "c") {
            if (inStyle || inTitle) misplaced.add(conditions[Number(match[2])]!);
          } else {
            const variable = vars[Number(match[2])]!;
            found.push({ name: variable.name, node: variable, tag, attribute: null, whole: false, inStyle, inTitle });
          }
        }
      },
    },
    { decodeEntities: false, lowerCaseTags: true, lowerCaseAttributeNames: true },
  );
  parser.write(probe);
  parser.end();
  return { placements: found, inAttributeNames, misplacedConditions: [...misplaced] };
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

/**
 * Why a required value does not count: missing, only tested in a condition,
 * or shown only on some paths (or only where nobody sees it).
 */
function requiredValueMessage(id: EmailTemplateId, name: string, type: TemplateValueType | undefined, use: { asValue: boolean } | undefined): string {
  const value = `{{${name}}}`;
  if (id === EMAIL_LAYOUT_KIND) {
    if (!use) return "The layout must include {{content}} where each email's content goes.";
    if (!use.asValue) return "The layout must show {{content}}, not only test it: {{#if content}} checks whether there is content but does not put it in the email. Put {{content}} where each email's content goes.";
    return "The layout must show {{content}} in every email: put it outside any condition (or inside {{#if content}}), not only in an {{else}}, under a condition on another value, or in the <title>.";
  }
  if (!use) return `This email must include ${value}: it is the reason the email is sent.`;
  const how = type === "html" ? `on its own between tags` : `as a whole link destination (href="${value}") or as visible text`;
  if (!use.asValue) {
    return `This email must show ${value}, not only test it: {{#if ${name}}} checks whether it is there but does not put it in the email. Insert ${value} ${how}; it is the reason the email is sent.`;
  }
  return `This email must show ${value} every time it is sent: it is only shown in an {{else}}, under a condition on another value, or where readers do not see it (such as the <title>). Insert ${value} ${how} outside any condition, or inside {{#if ${name}}}.`;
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
  const lineAt = lineIndex(source);
  let reported = 0;
  for (const [name, use] of templateReferences(nodes)) {
    if (reported >= MAX_TEMPLATE_ERRORS) break;
    const type = types[name];
    const line = context === "body" ? lineAt(use.offset) : undefined;
    const where = context === "subject" ? " in the subject" : "";
    if (!type) {
      reported += 1;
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
  const { placements: found, inAttributeNames, misplacedConditions } = placements(parsed.nodes);
  // A required value counts only where a reader sees it: visible text or a link destination.
  const seen = new Set(found.filter((placement) => !placement.inStyle && !placement.inTitle && (placement.attribute === null || placement.attribute === "href")).map((placement) => placement.node));
  for (const name of requiredFor(id)) {
    if (shownWheneverSet(parsed.nodes, name, (node) => seen.has(node))) continue;
    issues.push({ severity: "error", message: requiredValueMessage(id, name, types[name], references.get(name)) });
  }
  for (const condition of misplacedConditions) {
    issues.push({ severity: "error", message: `{{${condition}}} must start and end between tags: put the whole element (or whole text) inside the condition, not part of a tag, an attribute, a <style> block or the <title>.` });
  }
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
  // Emails people can unsubscribe from must link to their preferences page.
  // A layout (or a complete email sent without it) that leaves the link out
  // still works: the sender adds Yuyu's own unsubscribe line below it.
  if (offersUnsubscribe(id) && (id === EMAIL_LAYOUT_KIND || fullDocument) && !references.has("unsubscribeUrl")) {
    issues.push({
      severity: "warning",
      message: id === EMAIL_LAYOUT_KIND
        ? "The layout has no {{unsubscribeUrl}} link. Emails people can unsubscribe from (invitations, “Are you still coming?”, results and volunteer shift emails) will get Yuyu's own unsubscribe line added at the bottom."
        : "This complete HTML email has no {{unsubscribeUrl}} link, so Yuyu will add its own unsubscribe line at the bottom.",
    });
  }
  if (/<img\b(?![^<>]*\balt=)[^<>]*>/i.test(html)) {
    issues.push({ severity: "warning", message: "Some images have no alt text. Many email apps block images until the reader allows them; alt text is shown instead." });
  }

  if (subject !== null) issues.push(...checkEmailSubject(id, subject));
  return { html, subject, issues, fullDocument, ok: !issues.some((issue) => issue.severity === "error") };
}

/**
 * The last check on a rendered email, before it is sent or previewed: it is
 * sanitised again as output, and each private link (`secrets`, as rendered)
 * may appear only as a whole `href` or in visible text, never inside another
 * attribute, a stylesheet, the title or a comment. Returns the clean HTML, or
 * null when anything is out of place, so the caller sends Yuyu's own email.
 */
export function verifyRenderedEmail(html: string, secrets: readonly string[]): string | null {
  const { html: clean } = sanitizeEmailTemplateHtml(html);
  const exact = secrets.filter((secret) => secret.length > 0);
  if (exact.length === 0) return clean;
  // Also look for each link's token (its last path segment and query), in any
  // case and percent-decoded, so an encoded or re-cased copy is caught too.
  const needles = new Set<string>();
  for (const secret of exact) {
    needles.add(secret.toLowerCase());
    try {
      const url = new URL(secret);
      const token = `${url.pathname.split("/").filter(Boolean).pop() ?? ""}`;
      if (token.length >= 12) needles.add(token.toLowerCase());
    } catch {
      // Not a URL: the exact text is enough.
    }
  }
  const decode = (value: string) => {
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  };
  const leaks = (value: string) => {
    const forms = [value.toLowerCase(), decode(value).toLowerCase()];
    for (const needle of needles) if (forms.some((form) => form.includes(needle))) return true;
    return false;
  };
  let ok = true;
  const stack: string[] = [];
  const parser = new Parser(
    {
      onopentag(name, attributes) {
        stack.push(name);
        for (const [attribute, value] of Object.entries(attributes)) {
          // One private link may begin with another (an answer page and its "Yes" link).
          if (attribute === "href" && exact.includes(value.trim())) continue;
          if (leaks(value)) ok = false;
        }
      },
      onclosetag() {
        stack.pop();
      },
      ontext(text) {
        if ((stack.includes("style") || stack.includes("title")) && leaks(text)) ok = false;
      },
      oncomment(data) {
        if (leaks(data)) ok = false;
      },
    },
    { decodeEntities: true, lowerCaseTags: true, lowerCaseAttributeNames: true },
  );
  parser.write(clean);
  parser.end();
  return ok ? clean : null;
}
