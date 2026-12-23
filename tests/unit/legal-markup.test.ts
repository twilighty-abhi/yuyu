import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LegalBlocks } from "@/components/legal/LegalBlocks";
import {
  checkLegalBody,
  LEGAL_BODY_MAX,
  legalInlineText,
  legalSectionsToMarkup,
  parseLegalMarkup,
  safeLegalHref,
  type LegalBlock,
} from "@/lib/legalMarkup";
import { BASE_PRIVACY_SECTIONS } from "@/lib/privacyPolicy";
import { BASE_TERMS_SECTIONS } from "@/lib/termsOfUse";
import { cpuMs } from "../helpers/cpuTime";

const html = (source: string) => {
  const document = parseLegalMarkup(source);
  return renderToStaticMarkup(createElement(LegalBlocks, { blocks: [...document.intro, ...document.sections.flatMap((section) => section.blocks)] }));
};
const paragraphText = (block: LegalBlock) => (block.type === "paragraph" ? legalInlineText(block.content) : null);

describe("legal markup structure", () => {
  it("reads sections, subheadings, paragraphs and lists", () => {
    const document = parseLegalMarkup([
      "Intro line one",
      "continues here.",
      "",
      "## Who we are",
      "",
      "We run **free** events.",
      "",
      "### Contact",
      "- Email us",
      "- Or [write](https://example.org/contact)",
      "  on paper",
      "",
      "1. First",
      "2) Second",
      "",
      "# Also a section #",
    ].join("\r\n"));
    expect(document.intro).toEqual([{ type: "paragraph", content: [{ type: "text", text: "Intro line one continues here." }] }]);
    expect(document.sections.map((section) => [section.id, section.title])).toEqual([["who-we-are", "Who we are"], ["also-a-section", "Also a section"]]);
    expect(document.sections[0]!.blocks).toEqual([
      { type: "paragraph", content: [{ type: "text", text: "We run " }, { type: "strong", text: "free" }, { type: "text", text: " events." }] },
      { type: "subheading", text: "Contact" },
      {
        type: "list",
        ordered: false,
        items: [
          [{ type: "text", text: "Email us" }],
          [{ type: "text", text: "Or " }, { type: "link", text: "write", href: "https://example.org/contact" }, { type: "text", text: " on paper" }],
        ],
      },
      { type: "list", ordered: true, items: [[{ type: "text", text: "First" }], [{ type: "text", text: "Second" }]] },
    ]);
    expect(document.rejectedLinks).toEqual([]);
  });

  it("gives every section a unique, safe id", () => {
    const document = parseLegalMarkup("## Contact\n\n## Contact\n\n## 2027 changes\n\n## ¡Café!\n\n## ***\n\n## Legal TOC");
    // "legal-toc" is an id the page itself uses, so a section never takes it.
    expect(document.sections.map((section) => section.id)).toEqual(["contact", "contact-2", "section-2027-changes", "cafe", "section", "legal-toc-2"]);
  });

  it("keeps odd input as text", () => {
    const document = parseLegalMarkup("#no space\n\n##\n\n####### seven\n\n-not a bullet\n\n[unclosed](https://example.org\n\n**unclosed bold\n\n[](https://example.org)");
    expect(document.sections).toEqual([]);
    expect(document.intro.map(paragraphText)).toEqual([
      "#no space",
      "##",
      "####### seven",
      "-not a bullet",
      "[unclosed](https://example.org",
      "**unclosed bold",
      "[](https://example.org)",
    ]);
  });

  it("honours backslash escapes", () => {
    const document = parseLegalMarkup("\\## not a heading\n\n\\- not a bullet\n\n1\\. not numbered\n\n\\*\\*not bold\\*\\* and \\[not](a link) and a \\\\ backslash");
    expect(document.sections).toEqual([]);
    expect(document.intro.map(paragraphText)).toEqual(["## not a heading", "- not a bullet", "1. not numbered", "**not bold** and [not](a link) and a \\ backslash"]);
  });

  it("drops control characters and caps headings", () => {
    const document = parseLegalMarkup(`## ${"x".repeat(500)}\n\nA\u0000B\u0007C\u009FD`);
    expect(document.sections[0]!.title).toHaveLength(200);
    expect(paragraphText(document.sections[0]!.blocks[0]!)).toBe("ABCD");
  });

  it("is empty for blank input", () => {
    expect(parseLegalMarkup("  \n\n\t\n")).toEqual({ intro: [], sections: [], rejectedLinks: [] });
  });
});

describe("legal markup safety", () => {
  it("never renders HTML from the text", () => {
    const output = html([
      "<script>alert(1)</script>",
      "",
      "## <img src=x onerror=alert(1)>",
      "",
      "- <b onclick=alert(1)>bold</b>",
      "",
      "**<iframe src=//evil.example>**",
      "",
      "[<svg onload=alert(1)>](https://example.org)",
    ].join("\n"));
    expect(output).not.toMatch(/<script|<img|<b |<iframe|<svg/i);
    expect(output).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(output).toContain("&lt;b onclick=alert(1)&gt;bold&lt;/b&gt;");
  });

  it.each([
    "javascript:alert(1)",
    "JavaScript:alert(1)",
    " javascript:alert(1)",
    "java\tscript:alert(1)",
    "data:text/html;base64,PHNjcmlwdD4=",
    "vbscript:msgbox(1)",
    "file:///etc/passwd",
    "//evil.example/path",
    "/\\evil.example",
    "\\\\evil.example",
    "https://user:pass@example.org/",
    "ftp://example.org/file",
    "example.org",
    "relative/path",
    "mailto:a@example.org?bcc=b@example.org",
    "mailto:Name <a@example.org>",
    "#bad fragment",
    `https://example.org/${"a".repeat(2100)}`,
  ])("refuses the link target %j", (target) => {
    expect(safeLegalHref(target)).toBeNull();
    const output = html(`[click](${target})`);
    expect(output).not.toContain("href");
    expect(output).not.toMatch(/javascript:/i);
  });

  it.each([
    ["https://example.org/policy?x=1#y", "https://example.org/policy?x=1#y"],
    ["HTTP://Example.org", "http://example.org/"],
    ["/help/instance/settings", "/help/instance/settings"],
    ["#contact", "#contact"],
    ["mailto:privacy@example.org", "mailto:privacy@example.org"],
  ])("allows %j", (target, expected) => {
    expect(safeLegalHref(target)).toBe(expected);
  });

  it("shows a refused link's text and reports its target", () => {
    const document = parseLegalMarkup("Read [this](javascript:alert(1)) now.");
    expect(document.intro).toEqual([{ type: "paragraph", content: [{ type: "text", text: "Read this) now." }] }]);
    expect(document.rejectedLinks).toEqual(["javascript:alert(1"]);
    expect(html("Read [this](javascript:alert(1)) now.")).toBe("<p class=\"text-body text-ink-secondary\">Read this) now.</p>");
  });

  it("marks external links and keeps same-site links plain", () => {
    const output = html("[Help](/help) and [Site](https://example.org)");
    expect(output).toContain('<a href="/help" class=');
    expect(output).toContain('<a href="https://example.org/" class="font-medium text-ink underline underline-offset-4 decoration-line-strong hover:decoration-ink" rel="noopener noreferrer nofollow">Site</a>');
  });

  it("stays fast and bounded on very long or unbalanced input", () => {
    const hostile = [
      "[".repeat(LEGAL_BODY_MAX),
      "*".repeat(LEGAL_BODY_MAX),
      "[a](".repeat(LEGAL_BODY_MAX / 4),
      "#".repeat(LEGAL_BODY_MAX),
      `${"- ".repeat(LEGAL_BODY_MAX / 2)}`,
      `${"\\".repeat(LEGAL_BODY_MAX)}`,
      `${"**a".repeat(LEGAL_BODY_MAX / 3)}`,
    ];
    for (const source of hostile) {
      // CPU time, so a busy machine's scheduling delay is not counted as backtracking.
      expect(cpuMs(() => parseLegalMarkup(source + source))).toBeLessThan(2000);
    }
    // Only the first LEGAL_BODY_MAX characters are read.
    const long = parseLegalMarkup("a".repeat(LEGAL_BODY_MAX + 5000));
    expect(paragraphText(long.intro[0]!)).toHaveLength(LEGAL_BODY_MAX);
  });
});

describe("checking a body before it is saved", () => {
  it("accepts a normal body and normalises line endings", () => {
    expect(checkLegalBody("  ## Terms\r\n\r\nBe kind. [Help](/help)  ")).toEqual({ ok: true, body: "## Terms\n\nBe kind. [Help](/help)" });
  });

  it.each([
    ["blank", "   \n\n "],
    ["too long", "a".repeat(LEGAL_BODY_MAX + 1)],
    ["control characters", "## Terms\n\nBell\u0007"],
    ["an unsafe link", "## Terms\n\n[x](javascript:alert(1))"],
    ["a protocol-relative link", "[x](//evil.example)"],
  ])("refuses %s", (_label, body) => {
    expect(checkLegalBody(body)).toMatchObject({ ok: false });
  });

  it("accepts the maximum length", () => {
    expect(checkLegalBody("a".repeat(LEGAL_BODY_MAX)).ok).toBe(true);
  });
});

describe("built-in text in the editable format", () => {
  it.each([
    ["privacy", BASE_PRIVACY_SECTIONS],
    ["terms", BASE_TERMS_SECTIONS],
  ] as const)("round-trips the built-in %s text exactly", (_label, sections) => {
    const markup = legalSectionsToMarkup(sections);
    expect(checkLegalBody(markup).ok).toBe(true);
    const document = parseLegalMarkup(markup);
    expect(document.intro).toEqual([]);
    expect(document.rejectedLinks).toEqual([]);
    expect(document.sections.map((section) => section.title)).toEqual(sections.map((section) => section.title));
    expect(document.sections.map((section) => section.blocks.map(paragraphText))).toEqual(sections.map((section) => (Array.isArray(section.body) ? section.body : [section.body])));
  });

  it("escapes text that would read as formatting", () => {
    const sections = [{ id: "x", title: "C# and #1", body: ["# not a heading", "- not a bullet", "+ plus", "12. not numbered", "a [b](c) **d** \\ e", "*star"] }];
    const document = parseLegalMarkup(legalSectionsToMarkup(sections));
    expect(document.sections[0]!.title).toBe("C# and #1");
    expect(document.sections[0]!.blocks.map(paragraphText)).toEqual(sections[0]!.body);
  });
});
