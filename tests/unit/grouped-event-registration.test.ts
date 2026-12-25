import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

// Follow buttons call Server Actions (docs/FOLLOWERS.md); rendering never runs them.
vi.mock("@/app/actions/followers", () => ({ followOrganisation: vi.fn(), unfollowOrganisation: vi.fn(), announceEventToFollowers: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
// The registration confirmation's agenda offer (components/agenda/AgendaKeepOffer.tsx) imports Server Actions.
vi.mock("@/app/actions/agenda", () => ({ keepLocalAgendaStars: vi.fn() }));

import { RegistrationCard, type GroupEntry } from "@/components/event/RegistrationCard";

function render(groupEntry: GroupEntry | null, state: Partial<{ cancelled: boolean; open: boolean }> = {}) {
  return renderToStaticMarkup(
    createElement(RegistrationCard, {
      orgSlug: "acme",
      eventSlug: "workshop",
      eventTitle: "Workshop",
      organisation: { name: "Acme", slug: "acme", logoUrl: null },
      registrationFields: [],
      confirmedCount: null,
      capacity: null,
      state: { cancelled: false, open: false, full: false, approvalRequired: false, ...state },
      groupEntry,
    }),
  );
}

describe("grouped event registration card", () => {
  it("points a grouped event to its published group page instead of a dead end", () => {
    const html = render({ title: "Spring Fair", href: "/acme/g/spring-fair", walkInOnly: false });
    expect(html).toContain('href="/acme/g/spring-fair"');
    expect(html).toContain("Register on the Spring Fair page");
    expect(html).not.toContain("Registration closed");
    expect(html).not.toContain("Registration is closed.");
  });

  it("tells walk-in-only visitors that no registration is needed, with the group link", () => {
    const html = render({ title: "Spring Fair", href: "/acme/g/spring-fair", walkInOnly: true });
    expect(html).toContain("No registration needed – show your pass at the door.");
    expect(html).toContain('href="/acme/g/spring-fair"');
    expect(html).not.toContain("Register on the");
    expect(html).not.toContain("Registration closed");
  });

  it("keeps the closed state when there is no published group to point to", () => {
    const html = render(null);
    expect(html).toContain("Registration closed");
    expect(html).not.toContain("/g/");
  });

  it("never offers the group link for a cancelled event", () => {
    const html = render({ title: "Spring Fair", href: "/acme/g/spring-fair", walkInOnly: false }, { cancelled: true });
    expect(html).toContain("Event cancelled");
    expect(html).not.toContain("/acme/g/spring-fair");
  });
});
