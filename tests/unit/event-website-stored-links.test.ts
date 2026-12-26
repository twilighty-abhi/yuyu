import { describe, expect, it, vi } from "vitest";
import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";

// Follow buttons call Server Actions (docs/FOLLOWERS.md); rendering never runs them.
vi.mock("@/app/actions/followers", () => ({ followOrganisation: vi.fn(), unfollowOrganisation: vi.fn(), announceEventToFollowers: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }), usePathname: () => "/acme/meetup" }));
// The registration confirmation's agenda offer (components/agenda/AgendaKeepOffer.tsx) imports Server Actions.
vi.mock("@/app/actions/agenda", () => ({ keepLocalAgendaStars: vi.fn() }));

import { EventWebsiteShell } from "@/components/event/EventWebsiteShell";

type Props = ComponentProps<typeof EventWebsiteShell>;

function render(overrides: Partial<Props> = {}) {
  const props: Props = {
    orgSlug: "acme",
    organisation: { name: "Acme", logoUrl: null },
    preview: false,
    event: { slug: "meetup", title: "Meetup", coverImageUrl: null, location: "Town Hall", isOnline: false, status: "PUBLISHED", start: "2030-01-01T10:00:00.000Z", end: "2030-01-01T12:00:00.000Z", timezone: "UTC", capacity: null },
    page: { tagline: "", logoUrl: null, accentColor: null, aboutHtml: "", sections: ["SPONSORS", "VENUE", "RESOURCES", "CREW"].map((type) => ({ type, isVisible: true })) },
    highlights: [],
    sessions: [],
    speakers: [],
    sponsors: [{ id: "s1", name: "Bad sponsor", logoUrl: null, description: "", websiteUrl: "javascript:alert(1)", tier: "PARTNER" }],
    venue: { location: "Town Hall", mapLinkUrl: "javascript:alert(2)" },
    faqs: [],
    resources: [
      { id: "r1", title: "Slides", description: "", href: "https://example.test/slides" },
      { id: "r2", title: "Planted", description: "", href: "data:text/html,boom" },
    ],
    crew: [{ id: "c1", name: "Crew Member", role: "", bio: "", photoUrl: null, linkedinUrl: "javascript:alert(3)" }],
    registrationFields: [],
    confirmedCount: null,
    registrationOpen: false,
    registrationFull: false,
    approvalRequired: false,
    ...overrides,
  };
  return renderToStaticMarkup(createElement(EventWebsiteShell, props));
}

describe("event website: stored links and the map embed", () => {
  it("never renders a stored link that is not http(s)", () => {
    const html = render();
    expect(html).not.toMatch(/href="(javascript|data):/i);
    expect(html).not.toContain("alert(");
    expect(html).toContain('href="https://example.test/slides"');
    expect(html).not.toContain("Planted");
    // The venue still gets a directions link, built from the location.
    expect(html).toContain("https://www.google.com/maps/search/?api=1&amp;query=Town%20Hall");
  });

  it("links a sponsor straight to its website, or through the counted redirect on the live page (sponsor report)", () => {
    const sponsors = [
      { id: "s1", name: "Acme Robotics", logoUrl: null, description: "", websiteUrl: "https://acme.example.test/", tier: "GOLD" },
      { id: "s2", name: "Bad sponsor", logoUrl: null, description: "", websiteUrl: "javascript:alert(1)", tier: "PARTNER" },
    ];
    const preview = render({ sponsors });
    expect(preview).toContain('href="https://acme.example.test/"');
    expect(preview).not.toContain("/out/sponsor/");
    const live = render({ sponsors, countSponsorsForEventId: "evt_live" });
    expect(live).toContain('href="/out/sponsor/s1"');
    expect(live).toMatch(/href="\/out\/sponsor\/s1"[^>]*rel="sponsored noreferrer"/);
    expect(live).not.toContain("https://acme.example.test/");
    // A sponsor without a safe website gets no link at all, counted or not.
    expect(live).not.toContain("/out/sponsor/s2");
    expect(live).not.toContain("alert(");
  });

  it("sends the map provider the site's origin only, never the page address", () => {
    const html = render();
    expect(html).toMatch(/<iframe[^>]*referrerPolicy="strict-origin-when-cross-origin"/i);
    expect(html).not.toContain("no-referrer-when-downgrade");
  });
});
