import { describe, expect, it } from "vitest";

import { EMAIL_LAYOUT_KIND, EMAIL_TEMPLATE_KINDS, offersUnsubscribe, variablesFor } from "@/lib/emailTemplates/catalog";
import { LAYOUT_PRESETS } from "@/lib/emailTemplates/presets";
import { composeTemplatedEmail } from "@/lib/emailTemplates/render";
import { checkEmailTemplate } from "@/lib/emailTemplates/sanitize";

/*
 * {{unsubscribeUrl}} in organisation email templates (docs/EMAIL_TEMPLATES.md,
 * docs/EMAIL_PREFERENCES.md): offered by the layout and by the emails people
 * can unsubscribe from, a private link, and a warning (never an error) where
 * a design that frames those emails leaves it out.
 */

const warnings = (issues: Array<{ severity: string; message: string }>) => issues.filter((issue) => issue.severity === "warning").map((issue) => issue.message);
const UNSUBSCRIBE_WARNING = /\{\{unsubscribeUrl\}\}/;
const context = { organisation: "Riverside Makers", organisationUrl: "https://events.example.test/riverside", organisationLogoUrl: null, platformName: "Yuyu Events", platformHeader: "", platformFooter: "", accentColor: null };

describe("{{unsubscribeUrl}} in templates", () => {
  it("is offered by the layout and exactly the emails people can opt out of", () => {
    const optOut = EMAIL_TEMPLATE_KINDS.filter((kind) => kind.optOut).map((kind) => kind.id).sort();
    expect(optOut).toEqual(["attendance-check", "crew-shift-change", "crew-shift-schedule", "event-invite", "follower-new-event", "results-published"]);
    expect(offersUnsubscribe(EMAIL_LAYOUT_KIND)).toBe(true);
    for (const kind of EMAIL_TEMPLATE_KINDS) {
      const variable = variablesFor(kind.id).find((entry) => entry.name === "unsubscribeUrl");
      if (kind.optOut) expect(variable?.type, kind.id).toBe("secretUrl");
      else expect(variable, kind.id).toBeUndefined();
    }
    expect(variablesFor(EMAIL_LAYOUT_KIND).find((entry) => entry.name === "unsubscribeUrl")?.type).toBe("secretUrl");
  });

  it("places it in every layout preset", () => {
    for (const preset of LAYOUT_PRESETS) {
      const check = checkEmailTemplate(EMAIL_LAYOUT_KIND, preset.html, null);
      expect(check.ok, preset.id).toBe(true);
      expect(warnings(check.issues).filter((message) => UNSUBSCRIBE_WARNING.test(message)), preset.id).toEqual([]);
    }
  });

  it("warns, without refusing, when a layout leaves it out", () => {
    const check = checkEmailTemplate(EMAIL_LAYOUT_KIND, "<html><body>{{content}}</body></html>", null);
    expect(check.ok).toBe(true);
    expect(warnings(check.issues).some((message) => UNSUBSCRIBE_WARNING.test(message))).toBe(true);
  });

  it("warns for a complete email people can unsubscribe from, not for a ticket or a framed fragment", () => {
    const fullResults = checkEmailTemplate("results-published", '<html><body><a href="{{resultsUrl}}">Results</a></body></html>', "Out");
    expect(fullResults.ok).toBe(true);
    expect(warnings(fullResults.issues).some((message) => UNSUBSCRIBE_WARNING.test(message))).toBe(true);
    const withLink = checkEmailTemplate("results-published", '<html><body><a href="{{resultsUrl}}">Results</a> <a href="{{unsubscribeUrl}}">Stop</a></body></html>', "Out");
    expect(warnings(withLink.issues).some((message) => UNSUBSCRIBE_WARNING.test(message))).toBe(false);
    const fragment = checkEmailTemplate("results-published", '<p><a href="{{resultsUrl}}">Results</a></p>', "Out");
    expect(warnings(fragment.issues).some((message) => UNSUBSCRIBE_WARNING.test(message))).toBe(false);
    const ticket = checkEmailTemplate("registration-confirmed", '<html><body><a href="{{ticketUrl}}">Ticket</a></body></html>', "x");
    expect(warnings(ticket.issues).some((message) => UNSUBSCRIBE_WARNING.test(message))).toBe(false);
  });

  it("is unknown to emails people cannot unsubscribe from", () => {
    const check = checkEmailTemplate("registration-confirmed", '<p><a href="{{ticketUrl}}">Ticket</a> <a href="{{unsubscribeUrl}}">x</a></p>', "x");
    expect(check.ok).toBe(false);
  });

  it("is a private link: only a whole href or visible text", () => {
    const inAttribute = checkEmailTemplate("results-published", '<p><a href="{{resultsUrl}}" title="{{unsubscribeUrl}}">Results</a></p>', "x");
    expect(inAttribute.ok).toBe(false);
    const asImage = checkEmailTemplate(EMAIL_LAYOUT_KIND, '<div>{{content}}<img alt="" src="{{unsubscribeUrl}}"></div>', null);
    expect(asImage.ok).toBe(false);
  });

  it("renders in the layout only when the email has one", () => {
    const layout = { html: '<html><body>{{content}}<p>{{#if unsubscribeUrl}}<a href="{{unsubscribeUrl}}">Stop</a>{{/if}}</p></body></html>' };
    const url = "https://events.example.test/email/preferences/u1.sample-unsubscribe-token";
    const results = composeTemplatedEmail({ kind: "results-published", content: null, layout, context, values: { event: "Launch", resultsUrl: "https://events.example.test/r", unsubscribeUrl: url } });
    expect(results?.html).toContain(`<a href="${url}">Stop</a>`);
    const ticket = composeTemplatedEmail({ kind: "registration-confirmed", content: null, layout, context, values: { event: "Launch", ticketUrl: "https://events.example.test/ticket/t", unsubscribeUrl: url } });
    expect(ticket?.html).not.toContain("Stop");
    expect(ticket?.html).not.toContain(url);
  });
});
