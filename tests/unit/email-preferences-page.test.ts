import { beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

/*
 * The preferences page (`/email/preferences/:token`), Account → Email
 * preferences and the broadcast confirmation's skipped count
 * (docs/EMAIL_PREFERENCES.md), rendered without a browser.
 */

const mocks = vi.hoisted(() => ({
  load: vi.fn(),
  change: vi.fn(),
  changeAccount: vi.fn(),
  notFound: vi.fn(() => {
    throw new Error("NEXT_NOT_FOUND");
  }),
}));

vi.mock("next/navigation", () => ({ notFound: mocks.notFound, useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/lib/core/emailPreferences", () => ({ loadPreferencesForToken: mocks.load }));
vi.mock("@/app/actions/email-preferences", () => ({ changeEmailPreference: mocks.change, changeAccountEmailPreference: mocks.changeAccount }));
vi.mock("@/components/feedback/ToastProvider", () => ({ useToast: () => ({ showToast: vi.fn() }) }));

import EmailPreferencesPage, { metadata } from "@/app/email/preferences/[token]/page";
import { AccountEmailPreferences } from "@/components/account/email-preferences/AccountEmailPreferences";
import { unsubscribedText } from "@/components/broadcasts/SendConfirmDialog";

const TOKEN = `u1.${"A".repeat(120)}`;

async function renderPage(token: string) {
  const element = (await EmailPreferencesPage({ params: Promise.resolve({ token }) })) as ReactElement;
  return renderToStaticMarkup(element);
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("/email/preferences/:token", () => {
  it("is never indexed and never sends the link as a referrer", () => {
    expect(metadata.robots).toEqual({ index: false, follow: false });
    expect(metadata.referrer).toBe("no-referrer");
  });

  it("shows the organisation and event names and both switches, and changes nothing by opening", async () => {
    mocks.load.mockResolvedValue({ organisationName: "Fictional Makers", event: { title: "Spring Build Night", optedOut: false, coveredByOrganisation: false }, organisation: "subscribed" });
    const html = await renderPage(TOKEN);
    expect(mocks.load).toHaveBeenCalledWith(TOKEN);
    expect(html).toContain("Fictional Makers");
    expect(html).toContain("Emails about Spring Build Night");
    expect(html).toContain("All emails from Fictional Makers");
    expect(html).toContain("Unsubscribe");
    expect(html).not.toContain(TOKEN.slice(3, 40));
    expect(mocks.change).not.toHaveBeenCalled();
  });

  it("shows an event stopped by the organisation-wide choice as covered, with no button of its own", async () => {
    mocks.load.mockResolvedValue({ organisationName: "Fictional Makers", event: { title: "Spring Build Night", optedOut: false, coveredByOrganisation: true }, organisation: "stopped" });
    const html = await renderPage(TOKEN);
    expect(html).toContain("Stopped while you&#x27;re unsubscribed from all emails from Fictional Makers.");
    expect(html).toContain("Subscribe again");
    expect(html.match(/aria-label="Subscribe again to/g)).toHaveLength(1);
    expect(html).toContain("aria-label=\"Subscribe again to all Fictional Makers emails\"");
  });

  it("shows an event as covered when only the organisation-wide event emails are stopped", async () => {
    mocks.load.mockResolvedValue({ organisationName: "Fictional Makers", event: { title: "Spring Build Night", optedOut: false, coveredByOrganisation: true }, organisation: "partial" });
    const html = await renderPage(TOKEN);
    expect(html).toContain("Stopped while you&#x27;re unsubscribed from every event&#x27;s emails from Fictional Makers.");
    expect(html).not.toContain("aria-label=\"Unsubscribe from Spring Build Night emails\"");
    expect(html).not.toContain("aria-label=\"Subscribe again to Spring Build Night emails\"");
  });

  it("offers only the organisation switch when the email was not about one event", async () => {
    mocks.load.mockResolvedValue({ organisationName: "Fictional Makers", event: null, organisation: "partial" });
    const html = await renderPage(TOKEN);
    expect(html).not.toContain("Emails about");
    expect(html).toContain("Partly unsubscribed");
    expect(html).toContain("Unsubscribe from all");
    expect(html).toContain("Subscribe again");
  });

  it("is a plain 404 for a malformed token without a lookup, and for one the core refuses", async () => {
    await expect(renderPage("not-a-token")).rejects.toThrow("NEXT_NOT_FOUND");
    expect(mocks.load).not.toHaveBeenCalled();
    mocks.load.mockResolvedValue(null);
    await expect(renderPage(TOKEN)).rejects.toThrow("NEXT_NOT_FOUND");
  });
});

describe("Account → Email preferences", () => {
  const render = (data: Parameters<typeof AccountEmailPreferences>[0]["data"]) => renderToStaticMarkup(createElement(AccountEmailPreferences, { data }));

  it("asks for a verified address first", () => {
    expect(render({ state: "unverified" })).toContain("Verify your email address");
  });

  it("lists each organisation with its events and their states", () => {
    const html = render({
      state: "ready",
      email: "ada@example.test",
      truncated: false,
      organisations: [
        { id: "org_1", name: "Fictional Makers", logoUrl: null, state: "subscribed", events: [{ id: "evt_1", title: "Spring Build Night", dateLabel: "3 Mar 2027", optedOut: true, coveredByOrganisation: false }, { id: "evt_2", title: "Autumn Fair", dateLabel: "1 Oct 2026", optedOut: false, coveredByOrganisation: false }] },
      ],
    });
    expect(html).toContain("ada@example.test");
    expect(html).toContain("All emails from Fictional Makers");
    expect(html).toContain("Spring Build Night");
    expect(html).toContain("Unsubscribed");
    expect(html).toContain("Subscribed");
    expect(html).not.toContain("evt_1\"");
  });

  it("marks events covered by an organisation-wide event emails opt-out, even when the organisation is only partly unsubscribed", () => {
    const html = render({
      state: "ready",
      email: "ada@example.test",
      truncated: false,
      organisations: [
        { id: "org_1", name: "Fictional Makers", logoUrl: null, state: "partial", events: [{ id: "evt_1", title: "Spring Build Night", dateLabel: "3 Mar 2027", optedOut: false, coveredByOrganisation: true }] },
      ],
    });
    expect(html).toContain("stopped with every event&#x27;s emails from Fictional Makers");
    expect(html).not.toContain("aria-label=\"Unsubscribe from Spring Build Night emails\"");
  });

  it("explains an empty list", () => {
    expect(render({ state: "ready", email: "ada@example.test", truncated: false, organisations: [] })).toContain("Nothing to manage yet");
  });
});

describe("broadcast confirmation", () => {
  it("says how many will be skipped, or that an essential notice reaches them", () => {
    expect(unsubscribedText(1, false)).toBe("1 of them has unsubscribed from this event's emails and will be skipped.");
    expect(unsubscribedText(3, false)).toBe("3 of them have unsubscribed from this event's emails and will be skipped.");
    expect(unsubscribedText(2, true)).toBe("2 of them have unsubscribed from this event's emails. As an essential notice, it reaches them too.");
  });
});
