import { EMAIL_ALLOWED_TAGS, EMAIL_GLOBAL_ATTRIBUTES, EMAIL_META_NAMES, EMAIL_TAG_ATTRIBUTES } from "./allowlist";
import {
  COMMON_VARIABLES,
  EMAIL_LAYOUT,
  EMAIL_TEMPLATE_GROUPS,
  EMAIL_TEMPLATE_HTML_MAX,
  EMAIL_TEMPLATE_KINDS,
  EMAIL_TEMPLATE_SUBJECT_MAX,
  type EmailTemplateKindDef,
  type TemplateVariableDef,
} from "./catalog";
import { MAX_CONDITION_DEPTH, MAX_TEMPLATE_ERRORS, RENDERED_SUBJECT_MAX } from "./engine";

/*
 * The generated parts of docs/agents/email-templates.md: kind and value
 * tables from the catalogue, the sanitiser's allowlist and the limits.
 * `scripts/generate-agent-email-guide.mjs` writes them between
 * `<!-- BEGIN:generated:<name> -->` and `<!-- END:generated:<name> -->`
 * markers; `tests/unit/agent-email-template-guide.test.ts` fails when the
 * guide and the code disagree. Pure, with relative imports only, so the
 * script can load it with Node's type stripping.
 */

export const AGENT_EMAIL_GUIDE_PATH = "docs/agents/email-templates.md";

export const AGENT_GUIDE_SECTIONS = ["opt-out-kinds", "kinds", "common-values", "layout-values", "kind-values", "allowlist", "limits"] as const;

export type AgentGuideSection = (typeof AGENT_GUIDE_SECTIONS)[number];

const TYPE_NOTES: Record<TemplateVariableDef["type"], string> = {
  text: "text",
  url: "url",
  secretUrl: "secretUrl (private)",
  imageUrl: "imageUrl",
  html: "html (block)",
  flag: "flag",
  color: "color",
};

/** One table cell: one line, pipes escaped. */
function cell(value: string): string {
  return value.replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();
}

function code(value: string): string {
  return `\`${cell(value)}\``;
}

function sampleCell(variable: TemplateVariableDef): string {
  const sample = variable.sample;
  if (variable.type === "html") return sample ? "a block built by Yuyu" : "(filled at send time)";
  if (typeof sample === "boolean") return code(String(sample));
  if (sample === null || sample === undefined || sample === "") return "(empty)";
  return code(sample);
}

function valuesTable(variables: readonly TemplateVariableDef[]): string {
  const rows = variables.map((variable) => `| ${code(`{{${variable.name}}}`)} | ${TYPE_NOTES[variable.type]} | ${cell(variable.description)} | ${sampleCell(variable)} |`);
  return ["| Value | Type | What it holds | Sample |", "| --- | --- | --- | --- |", ...rows].join("\n");
}

function requiredCell(kind: EmailTemplateKindDef): string {
  return kind.required.length > 0 ? kind.required.map((name) => code(`{{${name}}}`)).join(", ") : "none";
}

function kindsTable(): string {
  const rows = EMAIL_TEMPLATE_KINDS.map(
    (kind) => `| ${code(kind.id)} | ${cell(kind.label)} | ${cell(kind.group)} | ${requiredCell(kind)} | ${kind.optOut ? "yes" : "no"} | ${code(kind.defaultSubject)} |`,
  );
  return [
    `${EMAIL_TEMPLATE_KINDS.length} content kinds and the layout (\`layout\`). "Opt-out" kinds can be unsubscribed from and offer \`{{unsubscribeUrl}}\`.`,
    "",
    "| Kind | Label | Group | Required value | Opt-out | Default subject |",
    "| --- | --- | --- | --- | --- | --- |",
    ...rows,
  ].join("\n");
}

/** Joins `a`, `b` and `c` the way the guide's prose does. */
function joinList(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

function optOutKinds(): string {
  const kinds = EMAIL_TEMPLATE_KINDS.filter((kind) => kind.optOut).map((kind) => code(kind.id));
  return `Recipients can unsubscribe from ${kinds.length} ${kinds.length === 1 ? "kind" : "kinds"}: ${joinList(kinds)} (\`optOut: true\` in the catalogue, "Opt-out" in the [kinds table](#7-the-kinds)).`;
}

function commonValues(): string {
  return [
    "Every content kind can use these values; the layout has its own list, below.",
    "",
    valuesTable(COMMON_VARIABLES),
  ].join("\n");
}

function layoutValues(): string {
  return [
    `Required: ${EMAIL_LAYOUT.required.map((name) => code(`{{${name}}}`)).join(", ")}. ${cell(EMAIL_LAYOUT.description)}`,
    "",
    valuesTable(EMAIL_LAYOUT.variables),
  ].join("\n");
}

function kindValues(): string {
  const parts: string[] = [];
  for (const group of EMAIL_TEMPLATE_GROUPS) {
    parts.push(`### ${group}`);
    for (const kind of EMAIL_TEMPLATE_KINDS.filter((entry) => entry.group === group)) {
      parts.push(
        `#### \`${kind.id}\`: ${cell(kind.label)}`,
        [
          cell(kind.description),
          "",
          `- Required: ${requiredCell(kind)}`,
          `- Default subject: ${code(kind.defaultSubject)}`,
          `- Opt-out: ${kind.optOut ? "yes, offers `{{unsubscribeUrl}}`" : "no, `{{unsubscribeUrl}}` is not available"}`,
          "- Also available: the common values",
        ].join("\n"),
        valuesTable(kind.variables),
      );
    }
  }
  return parts.join("\n\n");
}

function allowlist(): string {
  const tags = EMAIL_ALLOWED_TAGS.map((tag) => code(`<${tag}>`)).join(" ");
  const perTag = Object.entries(EMAIL_TAG_ATTRIBUTES).map(([tag, attributes]) => `| ${code(`<${tag}>`)} | ${attributes.map(code).join(", ")} |`);
  return [
    `**Tags kept** (${EMAIL_ALLOWED_TAGS.length}); every other tag is removed: ${tags}`,
    "",
    `**Attributes every kept tag may carry:** ${EMAIL_GLOBAL_ATTRIBUTES.map(code).join(", ")}`,
    "",
    "**Extra attributes by tag:**",
    "",
    "| Tag | Extra attributes |",
    "| --- | --- |",
    ...perTag,
    "",
    `**\`<meta name>\` values kept** (plus \`<meta charset>\`): ${EMAIL_META_NAMES.map(code).join(", ")}`,
  ].join("\n");
}

function limits(): string {
  return [
    "| Limit | Value |",
    "| --- | --- |",
    `| Template HTML, as typed (characters) | ${String(EMAIL_TEMPLATE_HTML_MAX).replace(/\B(?=(\d{3})+(?!\d))/g, ",")} |`,
    `| Subject template (characters) | ${EMAIL_TEMPLATE_SUBJECT_MAX} |`,
    `| Rendered subject (characters, one line) | ${RENDERED_SUBJECT_MAX} |`,
    `| Conditions nested inside each other | ${MAX_CONDITION_DEPTH} |`,
    `| Errors reported per check | ${MAX_TEMPLATE_ERRORS} |`,
  ].join("\n");
}

const BUILDERS: Record<AgentGuideSection, () => string> = {
  "opt-out-kinds": optOutKinds,
  kinds: kindsTable,
  "common-values": commonValues,
  "layout-values": layoutValues,
  "kind-values": kindValues,
  allowlist,
  limits,
};

/** The generated markdown for one section, without its markers. */
export function agentGuideSection(section: AgentGuideSection): string {
  return BUILDERS[section]();
}

function markers(section: AgentGuideSection) {
  return { begin: `<!-- BEGIN:generated:${section} -->`, end: `<!-- END:generated:${section} -->` };
}

/**
 * The guide with every generated section rewritten from the code. Throws
 * when a section's markers are missing, duplicated or out of order, so a
 * hand edit cannot quietly drop a table.
 */
export function updateAgentGuide(markdown: string): string {
  let out = markdown;
  for (const section of AGENT_GUIDE_SECTIONS) {
    const { begin, end } = markers(section);
    const start = out.indexOf(begin);
    const finish = out.indexOf(end);
    if (start === -1 || finish === -1 || finish < start || out.indexOf(begin, start + 1) !== -1 || out.indexOf(end, finish + 1) !== -1) {
      throw new Error(`${AGENT_EMAIL_GUIDE_PATH}: expected one ${begin} … ${end} pair.`);
    }
    out = `${out.slice(0, start + begin.length)}\n\n${agentGuideSection(section)}\n\n${out.slice(finish)}`;
  }
  return out;
}
