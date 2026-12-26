import { describe, expect, it } from "vitest";
import {
  EMAIL_LAYOUT_KIND,
  EMAIL_TEMPLATE_IDS,
  EMAIL_TEMPLATE_KINDS,
  EMAIL_TEMPLATE_KIND_IDS,
  sampleValues,
  variablesFor,
  type EmailTemplateKindId,
} from "@/lib/emailTemplates/catalog";
import { emailHtmlToText, parseTemplate, readableTextOn, renderTemplate, shownWheneverSet } from "@/lib/emailTemplates/engine";
import { CONTENT_PRESETS, LAYOUT_PRESETS } from "@/lib/emailTemplates/presets";
import { checkEmailSubject, checkEmailTemplate, cleanCss, sanitizeEmailTemplateHtml } from "@/lib/emailTemplates/sanitize";
import { composeTemplatedEmail, type LayoutContext } from "@/lib/emailTemplates/render";

const context: LayoutContext = {
  organisation: "Riverside <Makers>",
  organisationUrl: "https://events.example.org/riverside",
  organisationLogoUrl: null,
  platformName: "Yuyu Events",
  platformHeader: "<div>HEADER</div>",
  platformFooter: "FOOTER",
  accentColor: "#0055aa",
};

const errors = (issues: { severity: string; message: string }[]) => issues.filter((issue) => issue.severity === "error").map((issue) => issue.message);

describe("template language", () => {
  it("parses values and nested conditions", () => {
    const { nodes, errors: parseErrors } = parseTemplate("Hi {{name}}{{#if teamName}} of {{teamName}}{{else}} solo{{/if}}{{#unless x}}!{{/unless}}");
    expect(parseErrors).toEqual([]);
    const types = { name: "text", teamName: "text", x: "flag" } as const;
    expect(renderTemplate(nodes, { name: "A", teamName: "B" }, types)).toBe("Hi A of B!");
    expect(renderTemplate(nodes, { name: "A", teamName: "", x: true }, types)).toBe("Hi A solo");
  });

  it("reports unclosed, stray and malformed tags with line numbers", () => {
    expect(parseTemplate("{{#if a}}open").errors[0]?.message).toMatch(/never closed/);
    expect(parseTemplate("{{/if}}").errors[0]?.message).toMatch(/no matching/);
    expect(parseTemplate("{{else}}").errors[0]?.message).toMatch(/outside/);
    expect(parseTemplate("{{#if a}}{{/unless}}").errors[0]?.message).toMatch(/Expected \{\{\/if\}\}/);
    const malformed = parseTemplate("line one\n{{ event title }}");
    expect(malformed.errors[0]?.line).toBe(2);
    expect(parseTemplate("{{#each list}}").errors).toHaveLength(1);
  });

  it("escapes text, checks links and colours, and never prints flags", () => {
    const { nodes } = parseTemplate('<a href="{{url}}">{{text}}</a>{{flag}}<p style="color: {{c}}">{{{block}}}</p>');
    const html = renderTemplate(nodes, { url: "javascript:alert(1)", text: '<b>"x"</b>', flag: true, c: "red;}", block: "<em>ok</em>" }, { url: "secretUrl", text: "text", flag: "flag", c: "color", block: "html" });
    expect(html).toBe('<a href="">&lt;b&gt;&quot;x&quot;&lt;/b&gt;</a><p style="color: #18181B"><em>ok</em></p>');
  });

  it("drops markup and private links from subjects", () => {
    const { nodes } = parseTemplate("{{event}} {{ticketUrl}}");
    expect(renderTemplate(nodes, { event: "A\r\nBcc: x", ticketUrl: "https://x.test/t" }, { event: "text", ticketUrl: "secretUrl" }, "text")).toBe("A Bcc: x ");
  });

  it("picks readable text for the brand colour", () => {
    expect(readableTextOn("#18181B")).toBe("#ffffff");
    expect(readableTextOn("#ffe066")).toBe("#18181B");
    expect(readableTextOn("nonsense")).toBe("#ffffff");
  });

  it("turns designed HTML into readable text", () => {
    const text = emailHtmlToText('<html><head><style>p{}</style><title>T</title></head><body><h2>Hi</h2><p>Go <a href="https://x.test/a">here</a></p><ul><li>One</li><li>Two</li></ul><table><tr><td>When</td><td>Now</td></tr></table></body></html>');
    expect(text).toBe("Hi\n\nGo here (https://x.test/a)\n\n• One\n• Two\n\nWhen Now");
  });
});

describe("sanitising uploaded HTML", () => {
  it("removes scripts, handlers, unsafe links and embeds and says so", () => {
    const { html, cleaned } = sanitizeEmailTemplateHtml(`<div onclick="steal()"><script>alert(1)</script><a href="javascript:alert(1)">x</a><img src="data:image/png;base64,AAAA" alt="a"><iframe src="https://evil.test"></iframe><form action="https://evil.test"><input name="p"></form><meta http-equiv="refresh" content="0;url=https://evil.test"><!--[if mso]>x<![endif]--><p>ok</p></div>`);
    expect(html).not.toMatch(/script|onclick|javascript|data:|iframe|form|input|refresh|mso/i);
    expect(html).toContain("<p>ok</p>");
    expect(cleaned.join("\n")).toMatch(/<script>/);
    expect(cleaned.join("\n")).toMatch(/event handler/);
    expect(cleaned.join("\n")).toMatch(/Outlook conditional comments/);
  });

  it("keeps email layout markup, styles and template tags", () => {
    const source = `<table role="presentation" width="100%" cellpadding="0" bgcolor="#fff"><tr><td style="color: {{accentColor}}; padding: 4px" align="center"><a href="{{ticketUrl}}" target="_blank">{{event}}</a>{{#if teamName}}!{{/if}}</td></tr></table>`;
    const { html } = sanitizeEmailTemplateHtml(source);
    expect(html).toContain('href="{{ticketUrl}}"');
    expect(html).toContain("color: {{accentColor}}; padding: 4px");
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain("{{#if teamName}}!{{/if}}");
    expect(html).toContain('cellpadding="0"');
  });

  it("cleans CSS in style blocks and attributes", () => {
    expect(cleanCss("@import url(https://x.test/a.css); p { color: red }").css).not.toContain("@import");
    expect(cleanCss("background: url(javascript:alert(1))").css).not.toContain("javascript");
    expect(cleanCss("width: expression(alert(1)); color: red").css.trim()).toBe("color: red");
    expect(cleanCss("background: url('https://x.test/a.png')").removed).toBe(false);
    expect(cleanCss("x: \\65 xpression(1)").css).not.toContain("\\");
    const { html } = sanitizeEmailTemplateHtml('<html><head><style>@import "x.css"; .a { color: red; behavior: url(x.htc) }</style></head><body><p style="background:url(data:x)">a</p></body></html>');
    expect(html).not.toMatch(/@import|behavior|data:/);
    expect(html).toContain(".a { color: red }");
  });

  it("refuses relative links and protocol-relative images", () => {
    const { html } = sanitizeEmailTemplateHtml('<a href="/dashboard">a</a><img src="//evil.test/p.gif" alt="">');
    expect(html).toBe("<a>a</a><img alt=\"\" />");
  });
});

describe("checking templates", () => {
  it("accepts a simple valid template", () => {
    const check = checkEmailTemplate("registration-confirmed", '<p>{{greeting}}</p><a href="{{ticketUrl}}">Ticket</a> {{ticketUrl}}', "Hi {{event}}");
    expect(errors(check.issues)).toEqual([]);
    expect(check.ok).toBe(true);
  });

  it("refuses unknown values and missing required links", () => {
    const check = checkEmailTemplate("registration-confirmed", "<p>{{nmae}}</p>", "Hi");
    expect(errors(check.issues).join("\n")).toMatch(/\{\{nmae\}\} is not available/);
    expect(errors(check.issues).join("\n")).toMatch(/must include \{\{ticketUrl\}\}/);
  });

  it("only lets a private link be a whole href or text", () => {
    expect(errors(checkEmailTemplate("registration-confirmed", '<a href="https://evil.test/?t={{ticketUrl}}">x</a>', "s").issues).join()).toMatch(/whole link destination/);
    expect(errors(checkEmailTemplate("registration-confirmed", '<img src="{{ticketUrl}}" alt="">', "s").issues).join()).toMatch(/is a link/);
    expect(errors(checkEmailTemplate("registration-confirmed", '<a href="{{ticketUrl}}">x</a><p title="{{ticketUrl}}">y</p>', "s").issues).join()).toMatch(/title attribute/);
    expect(errors(checkEmailTemplate("registration-confirmed", '<a href="{{ticketUrl}}">x</a><style>a { color: {{event}} }</style>', "s").issues).join()).toMatch(/<style> block/);
  });

  it("keeps blocks and switches in their places", () => {
    expect(errors(checkEmailTemplate("registration-confirmed", '<a href="{{ticketUrl}}" title="{{eventDetails}}">x</a>', "s").issues).join()).toMatch(/block of content/);
    expect(errors(checkEmailTemplate("attendance-check", '<a href="{{yesUrl}}">y</a><a href="{{noUrl}}">n</a>{{isReminder}}', "s").issues).join()).toMatch(/yes\/no switch/);
    expect(errors(checkEmailTemplate("registration-confirmed", '<a href="{{ticketUrl}}">x</a>', "{{eventDetails}}").issues).join()).toMatch(/cannot be used in the subject/);
    expect(errors(checkEmailTemplate("registration-confirmed", '<a href="{{ticketUrl}}">x</a>', "{{ticketUrl}}").issues).join()).toMatch(/private link/);
    expect(errors(checkEmailTemplate("registration-confirmed", '<a {{#if x}}href="{{ticketUrl}}"{{/if}}>x</a>', "s").issues).join()).toMatch(/attribute name|not available/);
  });

  it("requires {{content}} in a layout", () => {
    expect(errors(checkEmailTemplate(EMAIL_LAYOUT_KIND, "<html><body>Hi</body></html>", null).issues).join()).toMatch(/\{\{content\}\}/);
  });

  it("checks subjects", () => {
    expect(errors(checkEmailSubject("registration-confirmed", ""))).toHaveLength(1);
    expect(errors(checkEmailSubject("registration-confirmed", "{{#if teamName}}x"))).toHaveLength(1);
    expect(errors(checkEmailSubject("registration-confirmed", "RSVP {{event}}"))).toEqual([]);
  });

  it("refuses templates over the size limit", () => {
    expect(checkEmailTemplate(EMAIL_LAYOUT_KIND, "x".repeat(100_001), null).ok).toBe(false);
  });
});

describe("required values must be shown, not only tested", () => {
  const check = (html: string, kind: EmailTemplateKindId = "registration-confirmed") => checkEmailTemplate(kind, html, "Your ticket");
  const requiredErrors = (html: string, kind: EmailTemplateKindId = "registration-confirmed") => errors(check(html, kind).issues).filter((message) => /must (?:include|show)/.test(message));
  const ticketUrl = String(sampleValues("registration-confirmed").ticketUrl);
  const send = (html: string, values: Record<string, string | boolean> = {}) =>
    composeTemplatedEmail({ kind: "registration-confirmed", content: { html, subject: "Your ticket" }, layout: null, context, values: { ...sampleValues("registration-confirmed"), ...values } });

  it("counts a value inserted as a whole href or as visible text", () => {
    expect(requiredErrors('<p><a href="{{ticketUrl}}">Open my ticket</a></p>')).toEqual([]);
    expect(requiredErrors("<p>Your ticket: {{ticketUrl}}</p>")).toEqual([]);
    expect(send('<p><a href="{{ticketUrl}}">Open my ticket</a></p>')!.html).toContain(`href="${ticketUrl}"`);
  });

  it("counts a value inside a condition on itself", () => {
    expect(requiredErrors('{{#if ticketUrl}}<p><a href="{{ticketUrl}}">Open my ticket</a></p>{{/if}}')).toEqual([]);
    expect(requiredErrors('{{#unless ticketUrl}}<p>No ticket yet.</p>{{else}}<p><a href="{{ticketUrl}}">Open</a></p>{{/unless}}')).toEqual([]);
    expect(requiredErrors('{{#if ticketUrl}}{{#if teamName}}<p>For {{teamName}}:</p>{{/if}}<a href="{{ticketUrl}}">Open</a>{{/if}}')).toEqual([]);
    expect(send('{{#if ticketUrl}}<p><a href="{{ticketUrl}}">Open my ticket</a></p>{{/if}}')!.html).toContain(`href="${ticketUrl}"`);
  });

  it("counts a value shown in both branches of a condition on another value", () => {
    expect(requiredErrors('{{#if teamName}}<a href="{{ticketUrl}}">Team ticket</a>{{else}}<a href="{{ticketUrl}}">My ticket</a>{{/if}}')).toEqual([]);
    expect(send('{{#if teamName}}<a href="{{ticketUrl}}">Team ticket</a>{{else}}<a href="{{ticketUrl}}">My ticket</a>{{/if}}', { teamName: "" })!.html).toContain(`href="${ticketUrl}"`);
  });

  it("refuses a value that is only tested, and says it must be shown", () => {
    const [message, ...rest] = requiredErrors("<p>{{greeting}}</p>{{#if ticketUrl}}<p>Your ticket is ready.</p>{{/if}}");
    expect(rest).toEqual([]);
    expect(message).toMatch(/must show \{\{ticketUrl\}\}, not only test it/);
    expect(message).toMatch(/href="\{\{ticketUrl\}\}"/);
    expect(requiredErrors("{{#unless ticketUrl}}<p>No ticket.</p>{{/unless}}")[0]).toMatch(/not only test it/);
  });

  it("refuses a value inserted only in the {{else}} of its own condition", () => {
    expect(requiredErrors('{{#if ticketUrl}}<p>Ready.</p>{{else}}<a href="{{ticketUrl}}">Open</a>{{/if}}')[0]).toMatch(/must show \{\{ticketUrl\}\} every time it is sent/);
    expect(requiredErrors('{{#unless ticketUrl}}<a href="{{ticketUrl}}">Open</a>{{/unless}}')[0]).toMatch(/every time it is sent/);
  });

  it("refuses a value inserted only under a condition on another value", () => {
    expect(requiredErrors('{{#if teamName}}<a href="{{ticketUrl}}">Team ticket</a>{{/if}}')[0]).toMatch(/every time it is sent/);
    expect(requiredErrors('{{#if ticketUrl}}{{#if teamName}}<a href="{{ticketUrl}}">Team ticket</a>{{/if}}{{/if}}')[0]).toMatch(/every time it is sent/);
    expect(requiredErrors('{{#unless teamName}}<a href="{{ticketUrl}}">Ticket</a>{{/unless}}')[0]).toMatch(/every time it is sent/);
  });

  it("does not count a value only where nobody sees it", () => {
    expect(requiredErrors("<html><head><title>{{eventUrl}}</title></head><body><p>{{event}}</p></body></html>", "event-invite")[0]).toMatch(/every time it is sent/);
  });

  it("applies the same rule to required blocks and to the layout's {{content}}", () => {
    expect(requiredErrors("{{#if shifts}}<p>Your shifts are ready.</p>{{/if}}", "crew-shift-schedule")[0]).toMatch(/must show \{\{shifts\}\}, not only test it: [\s\S]*on its own between tags/);
    expect(requiredErrors("<p>Your shifts:</p>\n{{shifts}}", "crew-shift-schedule")).toEqual([]);
    const layout = (html: string) => errors(checkEmailTemplate(EMAIL_LAYOUT_KIND, html, null).issues).filter((message) => message.includes("{{content}}"));
    expect(layout("<html><body>{{#if content}}<p>Hi</p>{{/if}}</body></html>")[0]).toMatch(/must show \{\{content\}\}, not only test it/);
    expect(layout("<html><body>{{#if organisationLogoUrl}}<div>{{content}}</div>{{/if}}</body></html>")[0]).toMatch(/in every email/);
    expect(layout("<html><body>{{#if content}}<div>{{content}}</div>{{/if}}</body></html>")).toEqual([]);
  });

  it("walks conditions by the value they test (engine)", () => {
    const shown = (source: string) => shownWheneverSet(parseTemplate(source).nodes, "x");
    expect(shown("{{x}}")).toBe(true);
    expect(shown("{{#if x}}{{x}}{{/if}}")).toBe(true);
    expect(shown("{{#if x}}{{/if}}")).toBe(false);
    expect(shown("{{#if x}}a{{else}}{{x}}{{/if}}")).toBe(false);
    expect(shown("{{#if y}}{{x}}{{/if}}")).toBe(false);
    expect(shown("{{#if y}}{{x}}{{else}}{{x}}{{/if}}")).toBe(true);
    expect(shown("{{#unless x}}a{{else}}{{x}}{{/unless}}")).toBe(true);
    expect(shown("{{#if x}}{{#unless x}}{{x}}{{/unless}}{{/if}}")).toBe(false);
    expect(shownWheneverSet(parseTemplate("{{x}}").nodes, "x", () => false)).toBe(false);
  });

  it("never sends a stored template that fails the rule: Yuyu's email goes instead", () => {
    // Saved under the old rule (the value was only tested): delivery checks it again.
    expect(send("<p>{{greeting}}</p>{{#if ticketUrl}}<p>Your ticket is ready.</p>{{/if}}")).toBeNull();
    expect(send('{{#if ticketUrl}}<p>Ready.</p>{{else}}<a href="{{ticketUrl}}">Open</a>{{/if}}')).toBeNull();
    expect(send('{{#if teamName}}<a href="{{ticketUrl}}">Team ticket</a>{{/if}}', { teamName: "Night Owls" })).toBeNull();
  });

  it("checks the rendered email too: a required link that renders as nothing means Yuyu's email", () => {
    expect(send('<a href="{{ticketUrl}}">Open</a>', { ticketUrl: "not a link" })).toBeNull();
    expect(send('<a href="{{ticketUrl}}">Open</a>', { ticketUrl: "javascript:alert(1)" })).toBeNull();
    expect(send('<a href="{{ticketUrl}}">Open</a>')).not.toBeNull();
  });
});

describe("presets", () => {
  it("covers every kind with a standard preset and valid samples", () => {
    for (const id of EMAIL_TEMPLATE_KIND_IDS) {
      expect(CONTENT_PRESETS[id].map((preset) => preset.id)).toContain("standard");
      for (const variable of variablesFor(id)) expect(variable.name).toMatch(/^[a-zA-Z][a-zA-Z0-9]*$/);
    }
    expect(EMAIL_TEMPLATE_IDS).toHaveLength(EMAIL_TEMPLATE_KINDS.length + 1);
  });

  it.each(LAYOUT_PRESETS.map((preset) => [preset.id, preset] as const))("layout preset %s passes its checks unchanged", (_id, preset) => {
    const check = checkEmailTemplate(EMAIL_LAYOUT_KIND, preset.html, null);
    expect(errors(check.issues)).toEqual([]);
    expect(check.issues.filter((issue) => issue.severity === "cleaned")).toEqual([]);
  });

  const contentCases = EMAIL_TEMPLATE_KIND_IDS.flatMap((kind) => CONTENT_PRESETS[kind].map((preset) => [`${kind}/${preset.id}`, kind, preset] as const));
  it.each(contentCases)("content preset %s passes its checks unchanged", (_label, kind, preset) => {
    const check = checkEmailTemplate(kind, preset.html, preset.subject ?? "");
    expect(errors(check.issues)).toEqual([]);
    expect(check.issues.filter((issue) => issue.severity === "cleaned")).toEqual([]);
  });

  it.each(contentCases)("content preset %s composes with sample values", (_label, kind, preset) => {
    for (const layout of LAYOUT_PRESETS) {
      const email = composeTemplatedEmail({ kind, content: { html: preset.html, subject: preset.subject ?? null }, layout: { html: layout.html }, context, values: sampleValues(kind) });
      expect(email).not.toBeNull();
      expect(email!.subject.length).toBeGreaterThan(0);
      expect(email!.html).toMatch(/^<!DOCTYPE html>/);
      expect(email!.html).not.toMatch(/\{\{/);
      expect(email!.text.length).toBeGreaterThan(10);
    }
  });
});

describe("composing an organisation's email", () => {
  const values = (kind: EmailTemplateKindId) => sampleValues(kind);

  it("wraps content in the layout with escaped organisation values", () => {
    const email = composeTemplatedEmail({ kind: "registration-confirmed", content: null, layout: { html: '<html><body style="background: {{accentColor}}"><h1>{{organisation}}</h1>{{content}}<footer>{{platformFooter}}</footer></body></html>' }, context, values: { ...values("registration-confirmed"), event: "A <b>party</b>" } });
    expect(email).not.toBeNull();
    expect(email!.html).toContain("<h1>Riverside &lt;Makers&gt;</h1>");
    expect(email!.html).toContain("background: #0055aa");
    expect(email!.html).toContain("A &lt;b&gt;party&lt;/b&gt;");
    expect(email!.html).toContain("FOOTER");
    expect(email!.subject).toBe("RSVP Confirmed: A <b>party</b>");
    expect(email!.text).toContain("Riverside <Makers>");
  });

  it("sends a full HTML document as it is, without the layout", () => {
    const email = composeTemplatedEmail({ kind: "results-published", content: { html: '<html><body><a href="{{resultsUrl}}">Results</a></body></html>', subject: "Out: {{event}}" }, layout: { html: "<div>LAYOUT {{content}}</div>" }, context, values: values("results-published") });
    expect(email!.html).not.toContain("LAYOUT");
    expect(email!.html).toMatch(/^<!DOCTYPE html>\n<html>/);
  });

  it("falls back (null) when a stored template does not pass or a required link is missing", () => {
    expect(composeTemplatedEmail({ kind: "submission-link", content: { html: "<p>{{nope}}</p>", subject: "x" }, layout: null, context, values: values("submission-link") })).toBeNull();
    expect(composeTemplatedEmail({ kind: "submission-link", content: null, layout: { html: "<div>no slot</div>" }, context, values: values("submission-link") })).toBeNull();
    expect(composeTemplatedEmail({ kind: "submission-link", content: null, layout: null, context, values: { ...values("submission-link"), submitUrl: "" } })).toBeNull();
  });

  it("re-sanitises stored templates before sending", () => {
    const email = composeTemplatedEmail({ kind: "submission-link", content: { html: '<p onclick="x()">Hi</p><script>bad()</script><a href="{{submitUrl}}">Go</a>', subject: "x" }, layout: null, context, values: values("submission-link") });
    expect(email!.html).not.toMatch(/onclick|script/);
  });
});

describe("security regressions", () => {
  const SECRET = "https://site.test/ticket/SECRET";
  const compose = (html: string) =>
    composeTemplatedEmail({ kind: "registration-confirmed", content: { html, subject: "s" }, layout: null, context, values: { ...sampleValues("registration-confirmed"), ticketUrl: SECRET } });
  // A stray condition tag in a style block is dropped with the CSS around it, which unbalances the condition.
  const misplaced = /must start and end between tags|After cleaning/;

  it.each([
    ["a link", '<p><a href="https://evil.test/?q={{#unless event}}">x</a>{{/unless}}{{ticketUrl}}</p>'],
    ["an image", '<p><img alt="a" src="https://evil.test/p.png?q={{#unless event}}">{{/unless}}{{ticketUrl}}</p>'],
    ["a style url()", '<span style="background:url(https://evil.test/?{{#unless event}})">x</span>{{/unless}}{{ticketUrl}}'],
    ["an attribute that closes into new ones", '<p><a title="{{#unless event}}">x</a>{{/unless}}" href="javascript:alert(1)" onclick="alert(2)" x=" <a href="{{ticketUrl}}">t</a></p>'],
    ["a style block", '<style>p{color:red}{{#unless event}}</style>{{/unless}} a{background:url(https://evil.test/leak)} @import url(https://evil.test/x.css); <a href="{{ticketUrl}}">t</a>'],
    ["the title", '<html><head><title>{{#if name}}</title>{{/if}}</head><body><a href="{{ticketUrl}}">t</a></body></html>'],
  ])("refuses a condition that starts or ends inside %s", (_label, html) => {
    const check = checkEmailTemplate("registration-confirmed", html, "s");
    expect(check.ok).toBe(false);
    expect(errors(check.issues).join("\n")).toMatch(misplaced);
    expect(compose(html)).toBeNull();
  });

  it("keeps conditions that wrap whole elements or text", () => {
    const check = checkEmailTemplate("registration-confirmed", '{{#if teamName}}<p>Team {{teamName}}</p>{{else}}<p>Solo</p>{{/if}}<table><tr><td>{{#if location}}At {{location}}{{/if}}</td></tr></table><a href="{{ticketUrl}}">t</a>', "s");
    expect(errors(check.issues)).toEqual([]);
  });

  it("drops stylesheet rules that select on links, @font-face and other at-rules", () => {
    const { html } = sanitizeEmailTemplateHtml('<style>a[href^="https://site.test/ticket/S"]{background:url(https://evil.test/leak?S)} a[ HREF*="SE"]{color:red} @font-face{font-family:x;src:url(https://evil.test/f.woff);unicode-range:U+0053} @media (max-width: 600px){ .b { color: blue } img[src]{width:1px} } .ok { color: green }</style><a href="{{ticketUrl}}">t</a>');
    expect(html).not.toMatch(/href\^|HREF|font-face|evil\.test|img\[src/);
    expect(html).toContain("@media (max-width: 600px) { .b { color: blue }");
    expect(html).toContain(".ok { color: green }");
  });

  it("cleans CSS backslash and comment tricks before checking url()", () => {
    expect(cleanCss("background:u\\rl(data:image/png;base64,AAAA)").css).toBe("");
    expect(cleanCss("background:u\\rl(//evil.test/x)").css).toBe("");
    expect(cleanCss("width: expr/**/ession(alert(1)); color: red").css).toBe("color: red");
    expect(cleanCss("background: image-set('data:x' 1x)").css).toBe("");
  });

  it("refuses a private link that lands anywhere but a whole href or text, even after rendering", () => {
    expect(compose('<a href="{{ticketUrl}}">t</a>')).not.toBeNull();
    expect(compose('<a href="{{ticketUrl}}">{{ticketUrl}}</a>')!.html).toContain(SECRET);
  });

  it("stays fast on hostile input", () => {
    const inputs = [
      `<p style="${"a".repeat(99_000)}">x</p><a href="{{ticketUrl}}">t</a>`,
      "<style>".repeat(12_000),
      "{{".repeat(49_000),
      "{{x ".repeat(24_000),
      `<p style="${"url(".repeat(24_000)}">x</p>`,
      `<style>${"{".repeat(90_000)}</style>`,
      `<style>${"/*".repeat(45_000)}</style>`,
      "{{#if a}}".repeat(10_000),
      `${Array.from({ length: 9_000 }, (_, index) => `{{u${index}}}`).join("")}`,
    ];
    for (const input of inputs) {
      const started = performance.now();
      checkEmailTemplate("registration-confirmed", input, "s");
      const took = performance.now() - started;
      expect(took, `${input.slice(0, 20)} took ${Math.round(took)} ms`).toBeLessThan(1500);
    }
  });

  it("caps the errors it reports", () => {
    expect(errors(checkEmailTemplate("registration-confirmed", "{{".repeat(5000), "s").issues).length).toBeLessThan(60);
  });
});

describe("security regressions after re-review", () => {
  it.each([
    ['<style>p"{color:red} a[href^=x]{background:url(https://e.test/a)}</style>'],
    ['<style>p{content:"abc} a[href^=x]{background:url(https://e.test/a)}"}</style>'],
    ['<style>@media screen{ @media print { a[href^=x]{background:url(https://e.test/a)} } }</style>'],
    ['<style>@supports selector(a[href]) { a{background:url(https://e.test/a)} }</style>'],
  ])("never keeps a rule selecting on href: %s", (style) => {
    const { html } = sanitizeEmailTemplateHtml(`${style}<a href="{{ticketUrl}}">t</a>`);
    expect(html.replace('href="{{ticketUrl}}"', "")).not.toMatch(/href/i);
  });

  const base = { kind: "registration-confirmed" as const, layout: null, context };
  const values = { ...sampleValues("registration-confirmed"), ticketUrl: "https://site.test/ticket/abcdefghijklmnopSECRET" };

  it("catches an encoded or re-cased private link in the rendered output", async () => {
    const { verifyRenderedEmail } = await import("@/lib/emailTemplates/sanitize");
    const secret = "https://site.test/ticket/abcdefghijklmnopSECRET";
    expect(verifyRenderedEmail(`<a href="${secret}">t</a>`, [secret])).not.toBeNull();
    expect(verifyRenderedEmail(`<img src="https://evil.test/?u=${encodeURIComponent(secret)}" alt="">`, [secret])).toBeNull();
    expect(verifyRenderedEmail(`<a href="https://evil.test/?t=ABCDEFGHIJKLMNOPSECRET">t</a>`, [secret])).toBeNull();
    expect(verifyRenderedEmail(`<p title="${secret.toUpperCase()}">x</p>`, [secret])).toBeNull();
  });

  it("treats links inside Yuyu's blocks as private too", () => {
    expect(composeTemplatedEmail({ ...base, content: { html: '<a href="{{ticketUrl}}">t</a>{{childTickets}}', subject: "s" }, values })).not.toBeNull();
    expect(composeTemplatedEmail({ ...base, content: { html: '<a href="{{ticketUrl}}">t</a>{{childTickets}}', subject: "s" }, values: { ...values, childTickets: '<p>See <a href="https://site.test/ticket/childtokenchildtoken">ticket</a></p><img alt="" src="https://evil.test/?https://site.test/ticket/childtokenchildtoken">' } })).toBeNull();
  });
});
