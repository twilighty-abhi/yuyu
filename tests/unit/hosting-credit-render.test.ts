import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MakerSection } from "@/components/landing/about/MakerSection";
import { EventFooterBrand, EventFooterLinks, SiteFooterCredit } from "@/components/chrome/SiteFooter";
import { resolveHostingCredit, type HostingCredit } from "@/lib/hostingCredit";

const defaults = resolveHostingCredit(null);
const hidden: HostingCredit = { enabled: false };
const custom = resolveHostingCredit({
  hostingCreditEnabled: true,
  hostingCreditName: "Example <b>Cloud</b> & Co",
  hostingCreditUrl: "https://cloud.example.org/",
  hostingCreditDescription: null,
  hostingCreditShowLogo: true,
});
const customWithoutLink = resolveHostingCredit({
  hostingCreditEnabled: true,
  hostingCreditName: "Example Cloud",
  hostingCreditUrl: null,
  hostingCreditDescription: "Kindly hosted by our volunteers.",
  hostingCreditShowLogo: false,
});

const maker = (hostingCredit: HostingCredit) => renderToStaticMarkup(createElement(MakerSection, { hostingCredit }));
const siteFooter = (credit: HostingCredit) => renderToStaticMarkup(createElement(SiteFooterCredit, { credit }));
const eventFooter = (credit: HostingCredit) => renderToStaticMarkup(createElement(EventFooterLinks, { credit }));

describe("About page hosting credit", () => {
  it("renders the built-in credit when nothing is saved", () => {
    const html = maker(defaults);
    expect(html).toContain('hosted on <a href="https://idlistack.com" target="_blank" rel="noopener noreferrer"');
    expect(html).toContain('src="/brand/idlistack-logo-black.png"');
    expect(html).toContain('src="/brand/idlistack-logo-white.png"');
    expect(html).toContain('alt="IdliStack"');
    expect(html).toContain("This copy of Yuyu runs on IdliStack, digital infrastructure");
    expect(html).toContain("Visit IdliStack");
    expect(html).toContain("md:grid-cols-2");
  });

  it("hides the card and the heading credit when switched off, leaving the maker card alone", () => {
    const html = maker(hidden);
    expect(html).not.toContain("Hosted on");
    expect(html).not.toContain("hosted on");
    expect(html).not.toContain("idlistack.com");
    expect(html).not.toContain("idlistack-logo");
    expect(html).not.toContain("md:grid-cols-2");
    expect(html).toContain("The maker");
  });

  it("escapes a custom name and shows it as text, with no logo", () => {
    const html = maker(custom);
    expect(html).not.toContain("<b>");
    expect(html).toContain("Example &lt;b&gt;Cloud&lt;/b&gt; &amp; Co");
    expect(html).not.toContain("idlistack");
    expect(html).toContain('href="https://cloud.example.org/" target="_blank" rel="noopener noreferrer"');
    expect(html).toContain("Visit Example &lt;b&gt;Cloud");
  });

  it("drops the links when a custom provider has none", () => {
    const html = maker(customWithoutLink);
    expect(html).toContain("hosted on Example Cloud</h2>");
    expect(html).toContain("Kindly hosted by our volunteers.");
    expect(html).not.toContain("Visit Example Cloud");
    expect(html).not.toContain("<img");
  });
});

describe("footer hosting credit", () => {
  it("credits the default provider in both footers", () => {
    expect(siteFooter(defaults)).toContain(' · Hosted on <a href="https://idlistack.com" target="_blank" rel="noopener noreferrer"');
    expect(eventFooter(defaults)).toContain('Hosted on <a href="https://idlistack.com" target="_blank" rel="noopener noreferrer"');
  });

  it("leaves the credit and its separator out when switched off", () => {
    const site = siteFooter(hidden);
    expect(site).toContain("Abhiram");
    expect(site).not.toContain("Hosted on");
    expect(site).not.toContain("·");
    const event = eventFooter(hidden);
    expect(event).toContain("Terms");
    expect(event).not.toContain("Hosted on");
    // Privacy · Terms · Source code, with no separator left for the credit.
    expect(event).toContain("Source code");
    expect(event.match(/·/g)).toHaveLength(2);
  });

  it("shows a custom provider's escaped name, linked only when it has a link", () => {
    expect(siteFooter(custom)).toContain('<a href="https://cloud.example.org/" target="_blank" rel="noopener noreferrer"');
    expect(siteFooter(custom)).toContain("Example &lt;b&gt;Cloud&lt;/b&gt; &amp; Co");
    const event = eventFooter(customWithoutLink);
    expect(event).toContain("<span>Example Cloud</span>");
    expect(event).not.toContain("idlistack");
  });
});

describe("event footer brand", () => {
  it("credits Yuyu and its author, the author linked to their site in a new tab", () => {
    const html = renderToStaticMarkup(createElement(EventFooterBrand));
    expect(html).toContain("Free event, powered by Yuyu");
    expect(html).toContain('Built by <a href="https://abhiramnj.com" target="_blank" rel="noopener noreferrer"');
    expect(html).toContain(">Abhiram</a>");
  });

  it("keeps the same author link in the site footer", () => {
    expect(siteFooter(resolveHostingCredit(null))).toContain('Built by <a href="https://abhiramnj.com" target="_blank" rel="noopener noreferrer"');
  });
});
