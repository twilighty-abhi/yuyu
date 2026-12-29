import { describe, expect, it } from "vitest";
import {
  BROADCAST_PLACEHOLDERS,
  BROADCAST_STARTER_TEMPLATES,
  BROADCAST_URL_PLACEHOLDERS,
  broadcastHtmlToText,
  defaultBroadcastTemplate,
  describeBroadcastAudience,
  privateLinksInSubject,
  renderBroadcastHtml,
  renderBroadcastTemplate,
  sampleBroadcastVariables,
} from "@/lib/broadcastTemplate";
import { cpuMs } from "../helpers/cpuTime";

const variables = {
  name: "Priya Nair",
  event: "Founders Mixer",
  eventDate: "Sat, Mar 7, 2026, 6:00 PM IST",
  location: "Community Hall",
  eventUrl: "https://events.test/org/mixer",
  ticketLink: "https://events.test/ticket/secret",
  feedbackUrl: "https://events.test/org/mixer/feedback",
  scheduleUrl: "https://events.test/org/mixer/schedule",
  organisation: "Tech4Good",
};

describe("broadcast subject templates", () => {
  it("replaces every documented placeholder, tolerating inner whitespace, and never puts a private link in a subject", () => {
    const template = BROADCAST_PLACEHOLDERS.map((p) => p.token).join(" | ") + " | {{ name }}";
    expect(renderBroadcastTemplate(template, variables)).toBe(
      "Priya Nair | Founders Mixer | Sat, Mar 7, 2026, 6:00 PM IST | Community Hall | https://events.test/org/mixer |  |  | https://events.test/org/mixer/schedule | Tech4Good | Priya Nair",
    );
    expect(renderBroadcastTemplate("Ticket {{ ticketLink }} {{feedbackUrl}}", variables)).toBe("Ticket  ");
  });

  it("names the private links a subject uses", () => {
    expect(privateLinksInSubject("Hi {{name}}, {{ ticketLink }} and {{feedbackUrl}} {{ticketLink}}")).toEqual(["ticketLink", "feedbackUrl"]);
    expect(privateLinksInSubject("Hi {{name}} {{eventUrl}}")).toEqual([]);
  });

  it("leaves unknown placeholders visible so typos are caught in the preview", () => {
    expect(renderBroadcastTemplate("Hi {{nmae}} and {{name}}", variables)).toBe("Hi {{nmae}} and Priya Nair");
  });

  it("falls back to a neutral greeting and strips control characters from names", () => {
    expect(renderBroadcastTemplate("Hello {{name}}", { ...variables, name: null })).toBe("Hello there");
    expect(renderBroadcastTemplate("Hello {{name}}", { ...variables, name: "  \u0000Asha\u0007 " })).toBe("Hello Asha");
    expect(renderBroadcastTemplate("Hello {{name}}", { ...variables, name: "   " })).toBe("Hello there");
  });

  it("uses the event page when a recipient has no ticket link", () => {
    expect(renderBroadcastHtml("<p>{{ticketLink}}</p>", { ...variables, ticketLink: null })).toBe("<p>https://events.test/org/mixer</p>");
  });
});

/** Every Object.prototype member a placeholder could be named after (letters only, as the pattern allows). */
const PROTOTYPE_NAMES = Object.getOwnPropertyNames(Object.prototype).filter((name) => /^[a-zA-Z]+$/.test(name));

describe("placeholders named after Object.prototype members", () => {
  it("covers the members a plain-object lookup would find", () => {
    expect(PROTOTYPE_NAMES).toEqual(expect.arrayContaining(["constructor", "toString", "valueOf", "hasOwnProperty", "isPrototypeOf", "propertyIsEnumerable", "toLocaleString"]));
  });

  it("stay as typed in the subject and the body, like any unknown placeholder", () => {
    for (const name of [...PROTOTYPE_NAMES, "proto"]) {
      const token = `{{${name}}}`;
      expect(renderBroadcastTemplate(`Hi ${token} {{name}}`, variables), name).toBe(`Hi ${token} Priya Nair`);
      expect(renderBroadcastHtml(`<p>Hi ${token} {{name}}</p><p><a href="${token}">x</a></p>`, variables), name).toBe(`<p>Hi ${token} Priya Nair</p><p><a href="${token}">x</a></p>`);
    }
    // __proto__ has underscores, which the placeholder pattern never matches.
    expect(renderBroadcastHtml("<p>{{__proto__}}</p>", variables)).toBe("<p>{{__proto__}}</p>");
  });
});

describe("private links in broadcast bodies", () => {
  it("fills in a private link as a whole link destination or as visible text", () => {
    const html = '<p><a class="cta" href="{{ticketLink}}">Ticket</a> <a href="{{ feedbackUrl }}">Feedback</a> {{ticketLink}}</p>';
    expect(renderBroadcastHtml(html, variables)).toBe(
      '<p><a class="cta" href="https://events.test/ticket/secret">Ticket</a> <a href="https://events.test/org/mixer/feedback">Feedback</a> https://events.test/ticket/secret</p>',
    );
  });

  it("takes a private link out of any other link destination, keeping the link and its text", () => {
    const html = '<p><a href="https://elsewhere.example/?t={{ticketLink}}&amp;f={{ feedbackUrl }}">Claim</a> <a href="mailto:x@elsewhere.example?body={{ticketLink}}">Mail</a></p>';
    const rendered = renderBroadcastHtml(html, variables);
    expect(rendered).toBe('<p><a href="https://elsewhere.example/?t=&amp;f=">Claim</a> <a href="mailto:x@elsewhere.example?body=">Mail</a></p>');
    expect(rendered).not.toContain("secret");
    expect(rendered).not.toContain("feedback");
  });

  it("takes out a private link typed right after a web address, in the HTML and the plain text", () => {
    for (const html of [
      "<p>Visit https://other.example/?t={{ticketLink}} now</p>",
      "<p>Visit https://other.example/?t=<em>{{ feedbackUrl }}</em> now</p>",
      '<p><a href="https://other.example/">https://other.example/?t={{ticketLink}}</a></p>',
      '<p><a href="https://other.example/">{{ticketLink}}</a></p>',
    ]) {
      const rendered = renderBroadcastHtml(html, variables);
      expect(rendered, html).not.toContain("secret");
      expect(rendered, html).not.toContain("/feedback");
      expect(broadcastHtmlToText(rendered), html).not.toMatch(/secret|\/feedback/);
    }
    // Visible text on its own, after whitespace, still shows the guest's link.
    const ok = renderBroadcastHtml("<p>Visit https://other.example/ or open {{ticketLink}}</p>", variables);
    expect(ok).toBe("<p>Visit https://other.example/ or open https://events.test/ticket/secret</p>");
    expect(broadcastHtmlToText(ok)).toBe("Visit https://other.example/ or open https://events.test/ticket/secret");
  });

  it("still fills public links inside another destination", () => {
    const html = '<p><a href="https://share.example/?u={{eventUrl}}">Share</a></p>';
    expect(renderBroadcastHtml(html, variables)).toBe('<p><a href="https://share.example/?u=https://events.test/org/mixer">Share</a></p>');
  });
});

describe("broadcast HTML bodies", () => {
  it("escapes substituted values in text and in link targets", () => {
    const html = '<p>Hello {{name}}</p><p><a class="cta" href="{{ticketLink}}">Ticket</a></p>';
    const rendered = renderBroadcastHtml(html, { ...variables, name: '<img src=x onerror="alert(1)">', ticketLink: 'https://events.test/t?a=1&b="2"' });
    expect(rendered).toBe('<p>Hello &lt;img src=x onerror=&quot;alert(1)&quot;&gt;</p><p><a class="cta" href="https://events.test/t?a=1&amp;b=&quot;2&quot;">Ticket</a></p>');
  });

  it("strips tags in linear time, even from a body of unclosed angle brackets", () => {
    for (const body of ["<".repeat(20_000), "<a ".repeat(6_000), `<p>${"<b".repeat(9_000)}</p>`]) {
      broadcastHtmlToText(body);
      // CPU time, so a busy machine's scheduling delay is not counted as backtracking.
      expect(cpuMs(() => broadcastHtmlToText(body)), body.slice(0, 6)).toBeLessThan(50);
    }
    expect(broadcastHtmlToText("<p>Hello <strong>there</strong></p>")).toBe("Hello there");
  });

  it("converts the supported HTML subset into readable plain text", () => {
    const html = '<h2>Agenda</h2><p>Hello <strong>Priya</strong>,<br>welcome &amp; enjoy.</p><ul><li>Doors: 6 PM</li><li>Talks: 7 PM</li></ul><p><a class="cta" href="https://events.test/ticket/abc">View your ticket</a></p><p><a href="https://events.test/x">https://events.test/x</a></p>';
    expect(broadcastHtmlToText(html)).toBe([
      "Agenda",
      "",
      "Hello Priya,",
      "welcome & enjoy.",
      "",
      "• Doors: 6 PM",
      "• Talks: 7 PM",
      "",
      "View your ticket (https://events.test/ticket/abc)",
      "",
      "https://events.test/x",
    ].join("\n"));
  });
});

describe("starter templates", () => {
  it("ships at least a dozen templates covering every phase of an event", () => {
    expect(BROADCAST_STARTER_TEMPLATES.length).toBeGreaterThanOrEqual(12);
    const groups = new Set(BROADCAST_STARTER_TEMPLATES.map((template) => template.group));
    expect([...groups]).toEqual(expect.arrayContaining(["Before the event", "During the event", "After the event", "Registration"]));
    const ids = BROADCAST_STARTER_TEMPLATES.map((template) => template.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(expect.arrayContaining(["reminder", "agenda", "know-before-you-go", "thank-you", "cancelled"]));
  });

  it("only uses known placeholders, valid link placeholders, and a non-empty audience", () => {
    const known = new Set(BROADCAST_PLACEHOLDERS.map((placeholder) => placeholder.token.replace(/[{}]/g, "")));
    for (const template of BROADCAST_STARTER_TEMPLATES) {
      for (const match of `${template.subject}${template.bodyHtml}`.matchAll(/\{\{\s*([a-zA-Z]+)\s*\}\}/g)) {
        expect(known.has(match[1]!), `${template.id} uses {{${match[1]}}}`).toBe(true);
      }
      for (const match of template.bodyHtml.matchAll(/href="\{\{\s*([a-zA-Z]+)\s*\}\}"/g)) {
        expect(BROADCAST_URL_PLACEHOLDERS as readonly string[]).toContain(match[1]);
      }
      expect(template.audience.statuses.length).toBeGreaterThan(0);
      expect(renderBroadcastHtml(template.bodyHtml, variables)).not.toMatch(/\{\{/);
      expect(renderBroadcastTemplate(template.subject, variables)).not.toMatch(/\{\{/);
    }
  });

  it("uses the first template as the default", () => {
    expect(defaultBroadcastTemplate()).toEqual({ subject: BROADCAST_STARTER_TEMPLATES[0]!.subject, body: BROADCAST_STARTER_TEMPLATES[0]!.bodyHtml });
  });
});

describe("audience helpers", () => {
  it("describes audiences in plain language", () => {
    expect(describeBroadcastAudience(["CONFIRMED"], "ANY")).toBe("confirmed registrations");
    expect(describeBroadcastAudience(["CONFIRMED", "WAITLISTED"], "NOT_CHECKED_IN")).toBe("confirmed, waitlisted registrations who did not check in");
    expect(describeBroadcastAudience(["CONFIRMED", "WAITLISTED", "PENDING_APPROVAL", "REJECTED"], "CHECKED_IN")).toBe("all registrations who checked in");
    expect(describeBroadcastAudience([], "ANY")).toBe("no registrations");
  });

  it("builds sample variables with derived links and location labels", () => {
    const base = { title: "Demo", startDateTime: new Date("2030-01-01T10:00:00Z"), timezone: "UTC", eventUrl: "https://events.test/o/e", organisationName: "Org" };
    const sample = sampleBroadcastVariables({ ...base, location: "", isOnline: true });
    expect(sample.location).toBe("Online");
    expect(sample.feedbackUrl).toBe("https://events.test/o/e/feedback");
    expect(sample.scheduleUrl).toBe("https://events.test/o/e/schedule");
    expect(sampleBroadcastVariables({ ...base, location: "", isOnline: false }).location).toBe("the venue");
    expect(sampleBroadcastVariables({ ...base, location: "Hall A", isOnline: false }, "Organiser").name).toBe("Organiser");
  });

  it("writes each link URL once in the plain-text version, decoded once", () => {
    expect(broadcastHtmlToText('<p><a href="https://example.test/?a=1&amp;b=2">https://example.test/?a=1&amp;b=2</a></p>')).toBe("https://example.test/?a=1&b=2");
    expect(broadcastHtmlToText('<p><a href="https://example.test/?q=&amp;lt;b&amp;gt;">Form</a></p>')).toBe("Form (https://example.test/?q=&lt;b&gt;)");
  });

  it("leaves out-of-range numeric entities as written instead of throwing", () => {
    const base = { title: "Demo", startDateTime: new Date("2030-01-01T10:00:00Z"), timezone: "UTC", location: "Hall A", isOnline: false, eventUrl: "https://events.test/o/e", organisationName: "Org" };
    // A name may carry such text (a longer run of digits reads like a phone number and becomes "there").
    const html = renderBroadcastHtml('<p><a href="https://forms.test/?n={{name}}">Form</a></p>', sampleBroadcastVariables(base, "&#x110000;"));
    expect(broadcastHtmlToText(html)).toBe("Form (https://forms.test/?n=&#x110000;)");
    expect(broadcastHtmlToText("<p>&#99999999; &#x110000; &#65;</p>")).toBe("&#99999999; &#x110000; A");
  });
});
