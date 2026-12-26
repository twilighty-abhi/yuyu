import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { EMAIL_UNSUBSCRIBE_PATH, UNSUBSCRIBE_LINK_LABEL, withUnsubscribeFooter } from "@/lib/email/unsubscribeLinks";
import { AGENT_EMAIL_GUIDE_PATH, AGENT_GUIDE_SECTIONS, agentGuideSection, updateAgentGuide } from "@/lib/emailTemplates/agentGuide";
import { EMAIL_ALLOWED_TAGS, EMAIL_META_NAMES } from "@/lib/emailTemplates/allowlist";
import {
  COMMON_VARIABLES,
  EMAIL_LAYOUT,
  EMAIL_LAYOUT_KIND,
  EMAIL_TEMPLATE_GROUPS,
  EMAIL_TEMPLATE_KINDS,
  isEmailTemplateId,
  offersUnsubscribe,
  sampleValues,
  type EmailTemplateId,
  type EmailTemplateKindId,
} from "@/lib/emailTemplates/catalog";
import { composeTemplatedEmail, type LayoutContext } from "@/lib/emailTemplates/render";
import { checkEmailTemplate, sanitizeEmailTemplateHtml } from "@/lib/emailTemplates/sanitize";

/*
 * docs/agents/email-templates.md (roadmap 8.1) is the reference AI agents
 * use to draft organisation email templates. Its tables are generated from
 * the catalogue, the sanitiser's allowlist and the limits; every worked
 * example in it is run through checkEmailTemplate here, so the guide cannot
 * drift from the code or teach a template that does not pass.
 */

const root = path.resolve(__dirname, "..", "..");
const guide = readFileSync(path.join(root, AGENT_EMAIL_GUIDE_PATH), "utf8");

type Example = { kind: string; subject: string | null; expect: "ok" | "warning" | "error" | "cleaned"; message: string | null; html: string };

const EXAMPLE = /^\*\*Check:\*\* kind `([^`]+)`(?: · subject `([^`]*)`)? · expect `(ok|warning|error|cleaned)`(?: · message `([^`]+)`)?\n\n```html\n([\s\S]*?)\n```/gm;

const examples: Example[] = [...guide.matchAll(EXAMPLE)].map((match) => ({
  kind: match[1]!,
  subject: match[2] ?? null,
  expect: match[3] as Example["expect"],
  message: match[4] ?? null,
  html: match[5]!,
}));

const context: LayoutContext = {
  organisation: "Riverside Makers",
  organisationUrl: "https://events.example.org/riverside-makers",
  organisationLogoUrl: null,
  platformName: "Yuyu Events",
  platformHeader: "<div>Yuyu Events</div>",
  platformFooter: "This email was sent by Yuyu Events.",
  accentColor: "#0b6e4f",
};

const bySeverity = (issues: Array<{ severity: string; message: string }>, severity: string) => issues.filter((issue) => issue.severity === severity).map((issue) => issue.message);

const layoutExample = () => examples.find((example) => example.kind === EMAIL_LAYOUT_KIND && example.expect === "ok")!;

function render(example: Example, layoutHtml: string | null) {
  const check = checkEmailTemplate(example.kind as EmailTemplateId, example.html, example.subject);
  if (example.kind === EMAIL_LAYOUT_KIND) {
    return composeTemplatedEmail({ kind: "registration-confirmed", content: null, layout: { html: check.html }, context, values: sampleValues("registration-confirmed") });
  }
  const kind = example.kind as EmailTemplateKindId;
  return composeTemplatedEmail({ kind, content: { html: check.html, subject: example.subject }, layout: layoutHtml === null ? null : { html: layoutHtml }, context, values: sampleValues(kind) });
}

describe("agent email template guide: generated tables", () => {
  it("matches the catalogue, the allowlist and the limits (run `npm run docs:agents` after changing them)", () => {
    expect(updateAgentGuide(guide)).toBe(guide);
  });

  it("has every generated section exactly once", () => {
    for (const section of AGENT_GUIDE_SECTIONS) {
      expect(guide.split(`<!-- BEGIN:generated:${section} -->`).length - 1, section).toBe(1);
      expect(guide.split(`<!-- END:generated:${section} -->`).length - 1, section).toBe(1);
    }
  });

  it("refuses a guide whose markers are missing, so a hand edit cannot drop a table", () => {
    expect(() => updateAgentGuide(guide.replace("<!-- END:generated:kinds -->", ""))).toThrow(/generated:kinds/);
    expect(() => updateAgentGuide(`${guide}\n<!-- BEGIN:generated:limits -->\n`)).toThrow(/generated:limits/);
  });

  it("lists every kind with its required values, opt-out and default subject, and every value of every kind", () => {
    const kinds = agentGuideSection("kinds");
    const values = agentGuideSection("kind-values");
    for (const kind of EMAIL_TEMPLATE_KINDS) {
      const row = kinds.split("\n").find((line) => line.startsWith(`| \`${kind.id}\` |`));
      expect(row, kind.id).toBeDefined();
      for (const name of kind.required) expect(row, kind.id).toContain(`\`{{${name}}}\``);
      expect(row, kind.id).toContain(kind.optOut ? "| yes |" : "| no |");
      expect(row, kind.id).toContain(`\`${kind.defaultSubject.replace(/\|/g, "\\|")}\``);
      expect(values, kind.id).toContain(`#### \`${kind.id}\`:`);
      for (const variable of kind.variables) expect(values, `${kind.id}.${variable.name}`).toContain(`| \`{{${variable.name}}}\` | `);
    }
    for (const group of EMAIL_TEMPLATE_GROUPS) expect(values).toContain(`### ${group}`);
    for (const variable of COMMON_VARIABLES) expect(agentGuideSection("common-values")).toContain(`| \`{{${variable.name}}}\` | `);
    for (const variable of EMAIL_LAYOUT.variables) expect(agentGuideSection("layout-values")).toContain(`| \`{{${variable.name}}}\` | `);
  });

  it("lists exactly the tags and meta names the sanitiser keeps", () => {
    const allowlist = agentGuideSection("allowlist");
    for (const tag of EMAIL_ALLOWED_TAGS) expect(allowlist).toContain(`\`<${tag}>\``);
    for (const name of EMAIL_META_NAMES) expect(allowlist).toContain(`\`${name}\``);
    // The sanitiser really uses the allowlist module: a listed tag survives, an unlisted one does not.
    expect(sanitizeEmailTemplateHtml("<center><p>Hi</p></center>").html).toBe("<center><p>Hi</p></center>");
    expect(sanitizeEmailTemplateHtml("<p>Hi</p><button>Go</button>").html).toBe("<p>Hi</p>Go");
  });

  it("names every opt-out kind in the unsubscribe section, in catalogue order", () => {
    const optOut = EMAIL_TEMPLATE_KINDS.filter((kind) => kind.optOut).map((kind) => `\`${kind.id}\``);
    expect(optOut.length).toBeGreaterThan(0);
    const section = guide.slice(guide.indexOf("## 5. The unsubscribe link"), guide.indexOf("## 6. Layout and content"));
    const list = optOut.length === 1 ? optOut[0] : `${optOut.slice(0, -1).join(", ")} and ${optOut[optOut.length - 1]}`;
    expect(section).toContain(`Recipients can unsubscribe from ${optOut.length} ${optOut.length === 1 ? "kind" : "kinds"}: ${list} (`);
    // The hand-written prose never fixes a count that would go stale when a kind is added.
    expect(guide).not.toMatch(/\b(?:two|three|four|five|six) opt-out kinds\b|unsubscribe from (?:two|three|four|five|six) kinds/);
  });
});

describe("agent email template guide: worked examples", () => {
  it("has one passing worked example per kind family, the layout, and the mistakes it warns about", () => {
    const passing = examples.filter((example) => example.expect === "ok");
    const families = new Set(passing.filter((example) => example.kind !== EMAIL_LAYOUT_KIND).map((example) => EMAIL_TEMPLATE_KINDS.find((kind) => kind.id === example.kind)!.group));
    expect([...families].sort()).toEqual([...EMAIL_TEMPLATE_GROUPS].sort());
    expect(layoutExample()).toBeDefined();
    expect(examples.filter((example) => example.expect === "error").length).toBeGreaterThanOrEqual(8);
    // Every fenced html block in the worked examples section is a checked example.
    const section = guide.slice(guide.indexOf("## 11. Worked examples"), guide.indexOf("## 12. Pre-flight checklist"));
    expect(section.split("```html").length - 1).toBe(examples.length);
  });

  it.each(examples.map((example, index) => [`${index + 1}: ${example.kind} (${example.expect}${example.message ? `: ${example.message}` : ""})`, example] as const))("example %s gets the result the guide states", (_label, example) => {
    expect(isEmailTemplateId(example.kind)).toBe(true);
    expect(example.subject === null).toBe(example.kind === EMAIL_LAYOUT_KIND);
    const check = checkEmailTemplate(example.kind as EmailTemplateId, example.html, example.subject);
    const errors = bySeverity(check.issues, "error");
    const warnings = bySeverity(check.issues, "warning");
    const cleaned = bySeverity(check.issues, "cleaned");
    switch (example.expect) {
      case "ok":
        expect(check.issues).toEqual([]);
        expect(check.ok).toBe(true);
        break;
      case "warning":
        expect(errors).toEqual([]);
        expect(cleaned).toEqual([]);
        expect(warnings.some((message) => message.includes(example.message!)), warnings.join("\n")).toBe(true);
        break;
      case "cleaned":
        expect(errors).toEqual([]);
        expect(cleaned.some((message) => message.includes(example.message!)), cleaned.join("\n")).toBe(true);
        break;
      case "error":
        expect(check.ok).toBe(false);
        expect(errors.some((message) => message.includes(example.message!)), errors.join("\n")).toBe(true);
        break;
    }
  });

  it("shows the required-value rule: only tested, only in an {{else}} or only under another value is refused, and never sent", () => {
    const ticketUrl = String(sampleValues("registration-confirmed").ticketUrl);
    const mistakes = examples.filter((example) => example.kind === "registration-confirmed" && example.expect === "error" && example.message?.startsWith("This email must show {{ticketUrl}}"));
    expect(mistakes).toHaveLength(3);
    for (const example of mistakes) {
      // Saved before the rule existed: delivery checks the stored source again and sends Yuyu's email.
      expect(composeTemplatedEmail({ kind: "registration-confirmed", content: { html: example.html, subject: example.subject }, layout: null, context, values: sampleValues("registration-confirmed") }), example.html).toBeNull();
    }
    const ownCondition = examples.find((example) => example.kind === "registration-confirmed" && example.expect === "ok" && example.html.includes('{{#if ticketUrl}}<p><a href="{{ticketUrl}}">'));
    expect(ownCondition).toBeDefined();
    expect(render(ownCondition!, null)!.html).toContain(`href="${ticketUrl}"`);
  });

  it("renders every passing example with sample values, alone and inside the guide's layout", () => {
    const layout = checkEmailTemplate(EMAIL_LAYOUT_KIND, layoutExample().html, null);
    expect(layout.ok).toBe(true);
    for (const example of examples.filter((entry) => entry.expect !== "error")) {
      for (const layoutHtml of [null, layout.html]) {
        const email = render(example, layoutHtml);
        expect(email, `${example.kind} ${layoutHtml ? "in the guide's layout" : "in the Standard layout"}`).not.toBeNull();
        expect(email!.subject.trim()).not.toBe("");
        expect(email!.text.trim()).not.toBe("");
        expect(email!.html).not.toMatch(/\{\{/);
      }
    }
  });

  it("puts the unsubscribe link only in emails people can unsubscribe from", () => {
    const layout = checkEmailTemplate(EMAIL_LAYOUT_KIND, layoutExample().html, null).html;
    const unsubscribe = String(sampleValues("event-invite").unsubscribeUrl);
    for (const example of examples.filter((entry) => entry.expect === "ok" && entry.kind !== EMAIL_LAYOUT_KIND)) {
      const email = render(example, layout)!;
      expect(email.html.includes(unsubscribe), example.kind).toBe(offersUnsubscribe(example.kind as EmailTemplateKindId));
      expect(email.html.includes(UNSUBSCRIBE_LINK_LABEL), example.kind).toBe(offersUnsubscribe(example.kind as EmailTemplateKindId));
    }
  });

  it("shows the footer fallback: a complete opt-out email without {{unsubscribeUrl}} gets Yuyu's line, one with it does not", () => {
    const preferencesUrl = String(sampleValues("event-invite").unsubscribeUrl);
    const links = {
      preferencesUrl,
      oneClickUrl: `https://events.example.org${EMAIL_UNSUBSCRIBE_PATH}?token=sample-unsubscribe-link`,
      headers: { "List-Unsubscribe": `<https://events.example.org${EMAIL_UNSUBSCRIBE_PATH}?token=sample-unsubscribe-link>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" as const },
    };
    const complete = examples.filter((example) => example.kind === "event-invite" && example.expect === "warning");
    expect(complete).toHaveLength(2);
    const [withLink, withoutLink] = complete.map((example) => render(example, null)!);
    expect(withLink!.html).toContain(`href="${preferencesUrl}"`);
    expect(withoutLink!.html).not.toContain(preferencesUrl);

    const keptAsDesigned = withUnsubscribeFooter(withLink!, links);
    expect(keptAsDesigned.html).toBe(withLink!.html);
    expect(keptAsDesigned.html).not.toContain("Don't want these emails?");

    const withFooter = withUnsubscribeFooter(withoutLink!, links);
    expect(withFooter.html).toContain("Don't want these emails?");
    expect(withFooter.html).toContain(`href="${preferencesUrl}"`);
    expect(withFooter.html.indexOf("Don't want these emails?")).toBeLessThan(withFooter.html.toLowerCase().lastIndexOf("</body"));
    expect(withFooter.text).toContain(preferencesUrl);
  });

  it("states the mail-client facts the guide relies on", () => {
    // The plain-text part drops images and writes links as "label (url)".
    const email = render({ kind: "results-published", subject: "Results", expect: "ok", message: null, html: '<p><img src="https://events.example.org/trophy.png" alt="Trophy" width="80" height="80"></p><p><a href="{{resultsUrl}}">See the results</a></p>' }, null)!;
    expect(email.text).not.toContain("Trophy");
    expect(email.text).toContain(`See the results (${String(sampleValues("results-published").resultsUrl)})`);
    // <!DOCTYPE> is dropped when cleaning and added back when sending.
    const layout = layoutExample();
    expect(checkEmailTemplate(EMAIL_LAYOUT_KIND, layout.html, null).html).not.toMatch(/<!doctype/i);
    expect(render(layout, null)!.html).toMatch(/^<!DOCTYPE html>/);
    // Dark-mode meta tags and @media blocks survive; @font-face does not.
    const cleaned = sanitizeEmailTemplateHtml(`${layout.html.replace("</style>", "@font-face { font-family: X; src: url(https://fonts.example.org/x.woff2); }</style>")}`).html;
    expect(cleaned).toContain('<meta name="color-scheme" content="light dark" />');
    expect(cleaned).toContain("@media (prefers-color-scheme: dark)");
    expect(cleaned).not.toContain("@font-face");
    // A layout link to {{unsubscribeUrl}} without a condition would leave its text without a link in other emails.
    const bare = layout.html.replace(/\{\{#if unsubscribeUrl\}\}(.*?)\{\{\/if\}\}/, "$1");
    expect(bare).not.toContain("{{#if unsubscribeUrl}}");
    const ticket = composeTemplatedEmail({ kind: "registration-confirmed", content: null, layout: { html: checkEmailTemplate(EMAIL_LAYOUT_KIND, bare, null).html }, context, values: sampleValues("registration-confirmed") })!;
    expect(ticket.html).toMatch(new RegExp(`<a style="[^"]*">${UNSUBSCRIBE_LINK_LABEL}</a>`));
  });
});
