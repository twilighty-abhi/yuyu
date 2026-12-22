import type { LegalSection } from "@/components/legal/LegalPage";

/**
 * The text format of the editable legal pages (/privacy and /terms): a small
 * Markdown subset that is parsed into plain data and rendered by React, so it
 * never produces HTML of its own.
 *
 *   ## Heading           a section (listed in "On this page"); "#" works too
 *   ### Subheading       a smaller heading inside a section
 *   blank line           separates paragraphs
 *   - item / * item      bulleted list; "1. item" numbered list
 *   **bold**             bold text
 *   [text](https://…)    a link: http(s), a same-site path such as /help,
 *                        a #fragment on the page, or mailto:address
 *   \*                   a backslash shows the next punctuation mark as is
 *
 * Everything else is text: raw HTML shows as typed. Unsafe links (such as
 * javascript:) are refused on save and shown as plain text if stored anyway.
 * Client-safe: the super-admin editor previews with the same parser.
 */

/** Longest body a super-admin can save; longer stored text is cut here before parsing. */
export const LEGAL_BODY_MAX = 60_000;
const HEADING_MAX = 200;
const HREF_MAX = 2048;

export type LegalInline =
  | { type: "text"; text: string }
  | { type: "strong"; text: string }
  | { type: "link"; text: string; href: string };

export type LegalBlock =
  | { type: "paragraph"; content: LegalInline[] }
  | { type: "subheading"; text: string }
  | { type: "list"; ordered: boolean; items: LegalInline[][] };

/** A section of a custom page: like a built-in section, with formatted blocks. */
export type LegalRichSection = { id: string; title: string; blocks: LegalBlock[] };

export type LegalDocument = {
  /** Blocks before the first heading, shown above the sections. */
  intro: LegalBlock[];
  sections: LegalRichSection[];
  /** Link targets that were refused (shown as plain text instead). */
  rejectedLinks: string[];
};

// Every C0 control character except tab and line feed, DEL and the C1 range.
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/;
const CONTROL_CHARACTERS_GLOBAL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;
// Characters a backslash can escape (CommonMark's ASCII punctuation).
const ESCAPABLE = new Set("!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~".split(""));
const ORDERED_MARKER = /^\d{1,9}[.)][ \t]+/;
const BULLET_MARKER = /^[-*+][ \t]+/;
const EMAIL_SHAPE = /^[^\s@<>()",;:\\/?#[\]]+@[^\s@<>()",;:\\/?#[\]]+\.[^\s@<>()",;:\\/?#[\]]+$/;
// Ids the page itself uses; a section never takes one of them.
const RESERVED_IDS = new Set(["legal-toc", "main", "main-content", "content"]);

/** Line endings to "\n", tabs kept, other control characters removed. */
function normalise(source: string) {
  return source.slice(0, LEGAL_BODY_MAX).replace(/\r\n?/g, "\n").replace(CONTROL_CHARACTERS_GLOBAL, "");
}

/**
 * The link target to render, or null when it is not allowed. Allowed: an
 * absolute http(s) URL without credentials, a same-site path ("/help", never
 * "//host" or "/\host"), a "#fragment", or "mailto:" with one plain address.
 */
export function safeLegalHref(raw: string): string | null {
  const value = raw.trim();
  if (!value || value.length > HREF_MAX || /\s/.test(value) || CONTROL_CHARACTERS.test(value)) return null;
  if (value.startsWith("#")) return /^#[A-Za-z0-9_-]{1,100}$/.test(value) ? value : null;
  if (value.startsWith("/")) {
    if (value.startsWith("//") || value.includes("\\")) return null;
    return value;
  }
  if (/^mailto:/i.test(value)) {
    const address = value.slice("mailto:".length);
    return address.length <= 254 && EMAIL_SHAPE.test(address) ? `mailto:${address}` : null;
  }
  if (!/^https?:\/\//i.test(value)) return null;
  try {
    const url = new URL(value);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || !url.hostname || url.username || url.password) return null;
    return url.href;
  } catch {
    return null;
  }
}

/** Removes backslash escapes; used for headings, which have no inline formatting. */
function unescapePlain(text: string) {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === "\\" && i + 1 < text.length && ESCAPABLE.has(text[i + 1]!)) {
      out += text[i + 1];
      i++;
    } else out += c;
  }
  return out;
}

/**
 * Inline text -> text, bold and link runs. Linear time: the next closing
 * bracket, parenthesis and "**" after every position are found in one
 * backward pass each, so unbalanced input cannot make it quadratic.
 */
function parseInline(raw: string, rejected: string[]): LegalInline[] {
  const chars: string[] = [];
  const literal: boolean[] = [];
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!;
    if (c === "\\" && i + 1 < raw.length && ESCAPABLE.has(raw[i + 1]!)) {
      chars.push(raw[i + 1]!);
      literal.push(true);
      i++;
    } else {
      chars.push(c);
      literal.push(false);
    }
  }
  const n = chars.length;
  const isMark = (i: number, mark: string) => i >= 0 && i < n && !literal[i] && chars[i] === mark;
  const nextOf = (matches: (i: number) => boolean) => {
    const next = new Int32Array(n + 2).fill(-1);
    for (let i = n - 1; i >= 0; i--) next[i] = matches(i) ? i : next[i + 1]!;
    return next;
  };
  const nextBracket = nextOf((i) => isMark(i, "]"));
  const nextParen = nextOf((i) => isMark(i, ")"));
  const nextDoubleStar = nextOf((i) => isMark(i, "*") && isMark(i + 1, "*"));
  const slice = (from: number, to: number) => chars.slice(from, to).join("");

  const out: LegalInline[] = [];
  let text = "";
  const pushText = (value: string) => { text += value; };
  const flush = () => {
    if (text) out.push({ type: "text", text });
    text = "";
  };

  let i = 0;
  while (i < n) {
    if (isMark(i, "*") && isMark(i + 1, "*")) {
      const close = i + 2 < n ? nextDoubleStar[i + 2]! : -1;
      const inner = close > i + 2 ? slice(i + 2, close) : "";
      if (close > 0 && inner.trim()) {
        flush();
        out.push({ type: "strong", text: inner });
        i = close + 2;
        continue;
      }
    }
    if (isMark(i, "[")) {
      const close = nextBracket[i + 1]!;
      if (close > i + 1 && isMark(close + 1, "(")) {
        const end = nextParen[close + 2]!;
        if (end > close + 1) {
          const label = slice(i + 1, close);
          const target = slice(close + 2, end);
          if (label.trim()) {
            const href = safeLegalHref(target);
            if (href) {
              flush();
              out.push({ type: "link", text: label, href });
            } else {
              rejected.push(target.trim().slice(0, 200));
              pushText(label);
            }
            i = end + 1;
            continue;
          }
        }
      }
    }
    pushText(chars[i]!);
    i++;
  }
  flush();
  return out;
}

/** "Who is responsible" -> "who-is-responsible"; unique within the page. */
function sectionId(title: string, used: Set<string>) {
  const base = title
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/g, "") || "section";
  const start = /^[a-z]/.test(base) ? base : `section-${base}`;
  let id = start;
  for (let n = 2; used.has(id) || RESERVED_IDS.has(id); n++) id = `${start}-${n}`;
  used.add(id);
  return id;
}

/** "## Title" -> { level: 2, text: "Title" }, or null when the line is not a heading. */
function headingOf(line: string): { level: number; text: string } | null {
  let level = 0;
  while (level < line.length && line[level] === "#") level++;
  if (level === 0 || level > 6 || (line[level] !== " " && line[level] !== "\t")) return null;
  let text = line.slice(level).trim();
  // A closing run of "#" (preceded by a space) is decoration, as in Markdown.
  let end = text.length;
  while (end > 0 && text[end - 1] === "#") end--;
  if (end < text.length && (end === 0 || text[end - 1] === " " || text[end - 1] === "\t")) text = text.slice(0, end).trim();
  text = unescapePlain(text).replace(/[ \t]+/g, " ").slice(0, HEADING_MAX).trim();
  return text ? { level, text } : null;
}

/** Parses a saved body. Never throws; any input gives a (possibly empty) document. */
export function parseLegalMarkup(source: string): LegalDocument {
  const rejectedLinks: string[] = [];
  const intro: LegalBlock[] = [];
  const sections: LegalRichSection[] = [];
  const used = new Set<string>();
  let blocks = intro;
  let paragraph: string[] = [];
  let list: { ordered: boolean; items: string[] } | null = null;

  const inline = (value: string) => parseInline(value.replace(/[ \t]+/g, " ").trim(), rejectedLinks);
  const flushParagraph = () => {
    const text = paragraph.join(" ").trim();
    if (text) blocks.push({ type: "paragraph", content: inline(text) });
    paragraph = [];
  };
  const flushList = () => {
    if (list) {
      const items = list.items.map((item) => item.trim()).filter(Boolean).map(inline);
      if (items.length) blocks.push({ type: "list", ordered: list.ordered, items });
    }
    list = null;
  };

  for (const rawLine of normalise(source).split("\n")) {
    const line = rawLine.trim();
    if (!line) {
      flushParagraph();
      flushList();
      continue;
    }
    const heading = headingOf(line);
    if (heading) {
      flushParagraph();
      flushList();
      if (heading.level <= 2) {
        const section: LegalRichSection = { id: sectionId(heading.text, used), title: heading.text, blocks: [] };
        sections.push(section);
        blocks = section.blocks;
      } else {
        blocks.push({ type: "subheading", text: heading.text });
      }
      continue;
    }
    const bullet = BULLET_MARKER.exec(line);
    const numbered = bullet ? null : ORDERED_MARKER.exec(line);
    const marker = bullet ?? numbered;
    if (marker) {
      flushParagraph();
      const ordered = Boolean(numbered);
      if (list && list.ordered !== ordered) flushList();
      list ??= { ordered, items: [] };
      list.items.push(line.slice(marker[0].length));
      continue;
    }
    // A line after a list item continues it (indented or not), as in
    // Markdown; a blank line ends the list.
    if (list) {
      list.items[list.items.length - 1] += ` ${line}`;
      continue;
    }
    flushList();
    paragraph.push(line);
  }
  flushParagraph();
  flushList();
  return { intro, sections, rejectedLinks };
}

export type LegalBodyCheck = { ok: true; body: string } | { ok: false; error: string };

/**
 * Checks a body before it is saved: trimmed, within the length limit, no
 * control characters, at least one heading or paragraph, and only allowed
 * links. Returns the text to store (line endings normalised).
 */
export function checkLegalBody(source: string): LegalBodyCheck {
  const body = source.replace(/\r\n?/g, "\n").trim();
  if (!body) return { ok: false, error: "Enter the page text, or reset to the built-in text." };
  if (body.length > LEGAL_BODY_MAX) return { ok: false, error: `The page text can be at most ${LEGAL_BODY_MAX.toLocaleString("en-GB")} characters.` };
  if (CONTROL_CHARACTERS.test(body)) return { ok: false, error: "The page text contains control characters. Paste it as plain text." };
  const parsed = parseLegalMarkup(body);
  if (parsed.intro.length === 0 && parsed.sections.length === 0) return { ok: false, error: "Enter the page text, or reset to the built-in text." };
  const bad = parsed.rejectedLinks[0];
  if (bad !== undefined) {
    return { ok: false, error: `This link is not allowed: “${bad.slice(0, 80) || "(empty)"}”. Use a full http(s):// address, a path on this site such as /help, or mailto:address.` };
  }
  return { ok: true, body };
}

/* ---------- Built-in text -> the editable format ---------- */

/** Escapes what the parser would read as formatting, so built-in text round-trips exactly. */
function escapeParagraph(text: string) {
  const escaped = text.replace(/[\\[\]*]/g, (c) => `\\${c}`);
  // A paragraph must not start like a heading or a list item.
  if (/^[#+-]/.test(escaped)) return `\\${escaped}`;
  return escaped.replace(/^(\d{1,9})([.)])/, "$1\\$2");
}

function escapeHeading(text: string) {
  return text.replace(/[\\#]/g, (c) => `\\${c}`);
}

/** The built-in sections as an editable body: "## Title" and one paragraph per block. */
export function legalSectionsToMarkup(sections: readonly LegalSection[]): string {
  return sections
    .map((section) => {
      const paragraphs = Array.isArray(section.body) ? section.body : [section.body];
      return [`## ${escapeHeading(section.title)}`, ...paragraphs.map(escapeParagraph)].join("\n\n");
    })
    .join("\n\n");
}

/** The plain text of an inline run (for tests and summaries). */
export function legalInlineText(content: LegalInline[]) {
  return content.map((part) => part.text).join("");
}
