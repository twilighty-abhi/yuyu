/*
 * The markup organisation email templates may keep (docs/EMAIL_TEMPLATES.md).
 * `sanitize.ts` enforces these lists; they live in their own pure module so
 * the agent guide (docs/agents/email-templates.md) is generated from the
 * same values and cannot drift from what the sanitiser does.
 */

export const EMAIL_ALLOWED_TAGS: readonly string[] = [
  "html", "head", "body", "title", "meta", "style",
  "table", "thead", "tbody", "tfoot", "tr", "td", "th", "caption", "colgroup", "col",
  "div", "span", "p", "br", "hr", "h1", "h2", "h3", "h4", "h5", "h6",
  "strong", "b", "em", "i", "u", "s", "strike", "small", "big", "sub", "sup", "mark",
  "a", "img", "ul", "ol", "li", "dl", "dt", "dd", "blockquote", "pre", "code",
  "center", "font", "section", "header", "footer", "article", "main", "aside", "nav", "figure", "figcaption", "address",
];

/** Attributes every allowed tag may carry. */
export const EMAIL_GLOBAL_ATTRIBUTES: readonly string[] = ["style", "class", "id", "align", "valign", "width", "height", "bgcolor", "dir", "lang", "title", "role", "aria-label", "aria-hidden"];

/** Extra attributes per tag, on top of the global ones. */
export const EMAIL_TAG_ATTRIBUTES: Readonly<Record<string, readonly string[]>> = {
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
export const EMAIL_META_NAMES: readonly string[] = ["viewport", "color-scheme", "supported-color-schemes", "x-apple-disable-message-reformatting", "format-detection"];
