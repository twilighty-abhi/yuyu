/*
 * The template language for organisation email templates
 * (docs/EMAIL_TEMPLATES.md). Pure and free of server imports, so the editor,
 * the preview and delivery share one parser.
 *
 *   {{event}}                 a value (escaped for HTML; links checked)
 *   {{{passes}}}              the same; three braces are accepted for
 *                             people used to Mustache, the value's type
 *                             decides how it is written, never the braces
 *   {{#if ticketUrl}}…{{else}}…{{/if}}
 *   {{#unless teamName}}…{{/unless}}
 *
 * Every value an organisation or attendee controls is HTML-escaped. Blocks
 * (type "html") are markup built by Yuyu itself. Link values are written
 * only when they are absolute http(s) URLs.
 */

export type TemplateValueType =
  /** Plain text: escaped. */
  | "text"
  /** A public link: http(s) only. */
  | "url"
  /** A private link (ticket, manage, claim): http(s) only; may only be a whole href or visible text. */
  | "secretUrl"
  /** An image address for `src`. */
  | "imageUrl"
  /** Markup built by Yuyu (lists of tickets, passes, details). */
  | "html"
  /** A yes/no switch for {{#if}}; never printed. */
  | "flag"
  /** A #rrggbb colour for styles. */
  | "color";

export type TemplateValue = string | boolean | null | undefined;

export type TemplateNode =
  | { type: "text"; value: string }
  | { type: "var"; name: string; offset: number }
  | { type: "if"; name: string; negate: boolean; then: TemplateNode[]; else: TemplateNode[]; offset: number };

export type TemplateIssueSeverity = "error" | "warning" | "cleaned";

export type TemplateIssue = {
  severity: TemplateIssueSeverity;
  message: string;
  /** 1-based line in the source the issue was found on, when known. */
  line?: number;
};

export type ParsedTemplate = { nodes: TemplateNode[]; errors: TemplateIssue[] };

const NAME = "[A-Za-z][A-Za-z0-9]*";
/** Every tag form the language knows. Anything else starting with "{{" is an error. */
const TAG = new RegExp(
  `\\{\\{\\{\\s*(${NAME})\\s*\\}\\}\\}|\\{\\{\\s*(?:(#if|#unless)\\s+(${NAME})|(else)|(\\/if|\\/unless)|(${NAME}))\\s*\\}\\}`,
  "y",
);

/**
 * Line numbers (1-based) for character offsets of one source, from an index
 * built once: looking up many offsets stays linear in the source length.
 */
export function lineIndex(source: string): (offset: number) => number {
  const starts = [0];
  for (let index = 0; index < source.length; index += 1) {
    if (source.charCodeAt(index) === 10) starts.push(index + 1);
  }
  return (offset) => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (starts[middle]! <= offset) low = middle;
      else high = middle - 1;
    }
    return low + 1;
  };
}

/** Line number (1-based) of a character offset. */
export function lineAt(source: string, offset: number): number {
  return lineIndex(source)(offset);
}

/** Conditions inside conditions, at most this deep (rendering and checks recurse). */
export const MAX_CONDITION_DEPTH = 20;

/** A template with more problems than this reports the first ones and stops. */
export const MAX_TEMPLATE_ERRORS = 25;

type Frame = { node: Extract<TemplateNode, { type: "if" }>; closer: "/if" | "/unless"; inElse: boolean; offset: number };

export function parseTemplate(source: string): ParsedTemplate {
  const errors: TemplateIssue[] = [];
  const lineAt = lineIndex(source);
  const root: TemplateNode[] = [];
  const stack: Frame[] = [];
  const target = () => {
    const frame = stack[stack.length - 1];
    if (!frame) return root;
    return frame.inElse ? frame.node.else : frame.node.then;
  };
  let index = 0;
  let textStart = 0;
  const flushText = (end: number) => {
    if (end > textStart) target().push({ type: "text", value: source.slice(textStart, end) });
  };

  while (index < source.length) {
    const open = source.indexOf("{{", index);
    if (open === -1) break;
    TAG.lastIndex = open;
    const match = TAG.exec(source);
    if (!match) {
      const snippet = source.slice(open, Math.min(source.length, open + 30)).split("\n")[0];
      errors.push({ severity: "error", message: `"${snippet}" is not a template tag. Use {{name}}, {{#if name}}, {{else}} or {{/if}}.`, line: lineAt(open) });
      if (errors.length >= MAX_TEMPLATE_ERRORS) break;
      // Skip the braces so the rest of the template is still checked.
      index = open + 2;
      continue;
    }
    flushText(open);
    const [, rawName, opener, condition, elseTag, closer, plainName] = match;
    if (rawName || plainName) {
      target().push({ type: "var", name: (rawName ?? plainName)!, offset: open });
    } else if (opener && condition) {
      if (stack.length >= MAX_CONDITION_DEPTH) {
        errors.push({ severity: "error", message: `Conditions are nested more than ${MAX_CONDITION_DEPTH} deep.`, line: lineAt(open) });
        return { nodes: root, errors };
      }
      const node: Extract<TemplateNode, { type: "if" }> = { type: "if", name: condition, negate: opener === "#unless", then: [], else: [], offset: open };
      target().push(node);
      stack.push({ node, closer: opener === "#if" ? "/if" : "/unless", inElse: false, offset: open });
    } else if (elseTag) {
      const frame = stack[stack.length - 1];
      if (!frame) errors.push({ severity: "error", message: "{{else}} is outside any {{#if}} or {{#unless}}.", line: lineAt(open) });
      else if (frame.inElse) errors.push({ severity: "error", message: "A condition can only have one {{else}}.", line: lineAt(open) });
      else frame.inElse = true;
    } else if (closer) {
      const frame = stack[stack.length - 1];
      if (!frame) {
        errors.push({ severity: "error", message: `{{${closer}}} has no matching opening tag.`, line: lineAt(open) });
      } else if (frame.closer !== closer) {
        errors.push({ severity: "error", message: `Expected {{${frame.closer}}} to close the condition opened on line ${lineAt(frame.offset)}, found {{${closer}}}.`, line: lineAt(open) });
        stack.pop();
      } else {
        stack.pop();
      }
    }
    index = TAG.lastIndex;
    textStart = index;
  }
  flushText(source.length);
  for (const frame of stack) {
    if (errors.length >= MAX_TEMPLATE_ERRORS) break;
    errors.push({ severity: "error", message: `The condition {{${frame.node.negate ? "#unless" : "#if"} ${frame.node.name}}} is never closed with {{${frame.closer}}}.`, line: lineAt(frame.offset) });
  }
  return { nodes: root, errors };
}

/** Every variable a template mentions, with the offset of its first use. */
export function templateReferences(nodes: TemplateNode[], out = new Map<string, { offset: number; asCondition: boolean; asValue: boolean }>()) {
  for (const node of nodes) {
    if (node.type === "var") {
      const seen = out.get(node.name);
      out.set(node.name, { offset: seen?.offset ?? node.offset, asCondition: seen?.asCondition ?? false, asValue: true });
    } else if (node.type === "if") {
      const seen = out.get(node.name);
      out.set(node.name, { offset: seen?.offset ?? node.offset, asCondition: true, asValue: seen?.asValue ?? false });
      templateReferences(node.then, out);
      templateReferences(node.else, out);
    }
  }
  return out;
}

/**
 * True when the value `name` is written out on every path that renders while
 * it is set, so an email with the value always shows it: outside any
 * condition, inside conditions on that same value (the {{#if name}} branch,
 * or the {{else}} of {{#unless name}}), or in both branches of a condition on
 * another value. A use only in a condition's test, only in the {{else}} of
 * its own {{#if}}, or only under a condition on another value does not count.
 * `counts` decides whether one insertion counts (the checker leaves out
 * places a reader never sees). Visits each node once.
 */
export function shownWheneverSet(nodes: TemplateNode[], name: string, counts: (node: Extract<TemplateNode, { type: "var" }>) => boolean = () => true): boolean {
  for (const node of nodes) {
    if (node.type === "var") {
      if (node.name === name && counts(node)) return true;
    } else if (node.type === "if") {
      if (node.name === name) {
        if (shownWheneverSet(node.negate ? node.else : node.then, name, counts)) return true;
      } else if (shownWheneverSet(node.then, name, counts) && shownWheneverSet(node.else, name, counts)) {
        return true;
      }
    }
  }
  return false;
}

export function escapeTemplateHtml(value: string): string {
  return value.replace(/[&<>'"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[char]!);
}

const CONTROL_CHARACTERS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

/** An absolute http(s) URL, or null. */
export function templateHttpUrl(value: string): string | null {
  const raw = value.trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
}

export const DEFAULT_TEMPLATE_ACCENT = "#18181B";

export function isTemplateColor(value: string): boolean {
  return /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(value);
}

/** Black or white text, whichever contrasts better with a #rrggbb background. */
export function readableTextOn(background: string): string {
  if (!isTemplateColor(background)) return "#ffffff";
  let hex = background.slice(1);
  if (hex.length === 3) hex = hex.split("").map((char) => char + char).join("");
  const channel = (offset: number) => {
    const value = parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  const luminance = 0.2126 * channel(0) + 0.7152 * channel(2) + 0.0722 * channel(4);
  // Contrast against white is (1.05)/(L+0.05); against black (L+0.05)/0.05.
  return 1.05 / (luminance + 0.05) >= (luminance + 0.05) / 0.05 ? "#ffffff" : "#18181B";
}

function truthy(value: TemplateValue): boolean {
  if (typeof value === "boolean") return value;
  return typeof value === "string" && value.trim().length > 0;
}

export type RenderMode = "html" | "text";

/**
 * Render parsed nodes. `types` says how each value is written; a name not in
 * `types` renders as nothing (templates are validated before they are saved,
 * so this only matters for a template saved before a variable was retired).
 */
export function renderTemplate(nodes: TemplateNode[], values: Record<string, TemplateValue>, types: Record<string, TemplateValueType>, mode: RenderMode = "html"): string {
  let out = "";
  for (const node of nodes) {
    if (node.type === "text") {
      out += node.value;
    } else if (node.type === "if") {
      const on = truthy(values[node.name]);
      out += renderTemplate((node.negate ? !on : on) ? node.then : node.else, values, types, mode);
    } else {
      out += renderTemplateValue(values[node.name], types[node.name], mode);
    }
  }
  return out;
}

/** One value exactly as `renderTemplate` writes it. */
export function renderTemplateValue(value: TemplateValue, type: TemplateValueType | undefined, mode: RenderMode): string {
  if (type === undefined || type === "flag" || typeof value !== "string") return "";
  const clean = value.replace(CONTROL_CHARACTERS, "");
  if (mode === "text") {
    // Subjects never carry markup or private links (both are refused when saving).
    if (type === "html" || type === "secretUrl") return "";
    return clean.replace(/[\r\n]+/g, " ");
  }
  switch (type) {
    case "html":
      return clean;
    case "url":
    case "secretUrl":
    case "imageUrl": {
      const url = templateHttpUrl(clean);
      return url ? escapeTemplateHtml(url) : "";
    }
    case "color":
      return isTemplateColor(clean) ? clean : DEFAULT_TEMPLATE_ACCENT;
    default:
      return escapeTemplateHtml(clean);
  }
}

const NAMED_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", middot: "·", mdash: "—", ndash: "–", rsquo: "’", lsquo: "‘", ldquo: "“", rdquo: "”", hellip: "…", copy: "©" };

function decodeEntities(value: string) {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
    if (entity[0] === "#") {
      const code = entity[1]?.toLowerCase() === "x" ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return NAMED_ENTITIES[entity.toLowerCase()] ?? match;
  });
}

/**
 * The plain-text part for a designed email: the visible words, links as
 * "label (url)", one line per block. Linear in the input length.
 */
export function emailHtmlToText(html: string): string {
  const text = html
    .replace(/\r\n?/g, "\n")
    .replace(/<(head|style|title|script)\b[^<>]*>[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/\n/g, " ")
    .replace(/<a\b[^<>]*href="([^"]*)"[^<>]*>([\s\S]*?)<\/a\s*>/gi, (_match, href: string, inner: string) => {
      const label = inner.replace(/<[^<>]*>/g, "").replace(/\s+/g, " ").trim();
      if (!/^(https?:|mailto:|tel:)/i.test(href)) return label;
      return label && decodeEntities(label) !== decodeEntities(href) ? `${label} (${href})` : href;
    })
    .replace(/<li\b[^<>]*>/gi, "\n• ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|h[1-6]|ul|ol|blockquote|table|div|tr|center|pre)\s*>/gi, "\n\n")
    .replace(/<(hr)\b[^<>]*>/gi, "\n—\n")
    .replace(/<\/t[dh]\s*>/gi, " ")
    .replace(/<[^<>]*>/g, "");
  return decodeEntities(text)
    .split("\n")
    .map((line) => line.replace(/[ \t ]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** A rendered subject is cut to this many characters. */
export const RENDERED_SUBJECT_MAX = 240;

/** Subjects are one line, without control characters, at most RENDERED_SUBJECT_MAX characters. */
export function templateHeaderText(value: string): string {
  return value.replace(/[\u0000-\u001F\u007F]+/g, " ").replace(/\s+/g, " ").trim().slice(0, RENDERED_SUBJECT_MAX);
}
