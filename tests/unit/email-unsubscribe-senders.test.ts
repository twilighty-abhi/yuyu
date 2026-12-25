import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { TemplateValue } from "@/lib/emailTemplates/engine";

/*
 * Non-essential email carries its unsubscribe links (docs/EMAIL_PREFERENCES.md):
 * the RFC 8058 headers, and exactly one link to the preferences page, from
 * the organisation's own design when it places {{unsubscribeUrl}}, otherwise
 * Yuyu's footer line. Essential mail never carries them.
 */

const mocks = vi.hoisted(() => ({ sendMail: vi.fn(), layout: { html: "" } }));
vi.mock("@/lib/email/transporter", () => ({
  getEmailTransport: vi.fn().mockResolvedValue({ transporter: { sendMail: mocks.sendMail }, from: "Yuyu <noreply@example.test>" }),
}));
vi.mock("@/lib/emailTemplates/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/emailTemplates/store")>();
  const { composeTemplatedEmail } = await import("@/lib/emailTemplates/render");
  return {
    ...actual,
    organisationEmail: async (organisationId: string | null | undefined, kind: Parameters<typeof composeTemplatedEmail>[0]["kind"], values: Record<string, TemplateValue>) => {
      if (!organisationId) return null;
      return composeTemplatedEmail({
        kind,
        content: null,
        layout: { html: mocks.layout.html },
        context: { organisation: "Riverside Makers", organisationUrl: "https://events.example.test/riverside", organisationLogoUrl: null, platformName: "Yuyu Events", platformHeader: "", platformFooter: "", accentColor: "#0055aa" },
        values,
      });
    },
  };
});

import { RsvpStatus } from "@prisma/client";
import { sendAttendanceCheckEmail, sendEventBroadcast, sendEventInvitation, sendResultsPublishedEmail, sendRSVPConfirmation } from "@/lib/email";
import { emailKey } from "@/lib/email/emailKey";
import { unsubscribeLinksFor, type UnsubscribeLinks } from "@/lib/email/unsubscribeLinks";
import { standardLayoutPreset } from "@/lib/emailTemplates/presets";

const BARE_LAYOUT = '<html><body><div id="org-layout">{{content}}</div></body></html>';
const OWN_LINK_LAYOUT = '<html><body><div id="org-layout">{{content}}</div><p>{{#if unsubscribeUrl}}<a href="{{unsubscribeUrl}}">Stop these</a>{{/if}}</p></body></html>';

let links: UnsubscribeLinks;
let token: string;

beforeAll(() => {
  vi.stubEnv("MFA_ENCRYPTION_KEY", Buffer.alloc(32, 3).toString("base64"));
  vi.stubEnv("NEXT_PUBLIC_BASE_URL", "https://events.example.test");
  links = unsubscribeLinksFor({ emailKey: emailKey("guest@example.test"), organisationId: "org_1", eventId: "evt_1", category: "event_messages" })!;
  token = new URL(links.oneClickUrl).searchParams.get("token")!;
});
afterAll(() => {
  vi.unstubAllEnvs();
});
beforeEach(() => {
  mocks.sendMail.mockClear();
  mocks.layout.html = BARE_LAYOUT;
});

const base = { to: "guest@example.test", eventTitle: "Launch night", messageId: "<stable@outbox.invalid>" };

const senders: Array<[string, (organisationId: string | null, unsubscribe: UnsubscribeLinks | null) => Promise<void>]> = [
  ["invitation", (organisationId, unsubscribe) => sendEventInvitation({ ...base, organisationId, unsubscribe, organisationName: "Riverside", orgSlug: "riverside", eventSlug: "launch" })],
  ["attendance question", (organisationId, unsubscribe) => sendAttendanceCheckEmail({ ...base, organisationId, unsubscribe, organisationName: "Riverside", startDateTime: new Date("2031-01-01T10:00:00Z"), timezone: "UTC", location: "Hall A", attendPath: `/attend/${"A".repeat(43)}` })],
  ["results", (organisationId, unsubscribe) => sendResultsPublishedEmail({ ...base, organisationId, unsubscribe, resultsPath: "/riverside/launch/results" })],
  ["broadcast", (_organisationId, unsubscribe) => sendEventBroadcast({ ...base, unsubscribe, subject: "Doors open", bodyHtml: "<p>See you</p>", bodyText: "See you", organisationName: "Riverside" })],
];

type Sent = { html: string; text: string; headers?: Record<string, string> };
const sent = () => mocks.sendMail.mock.calls[0]![0] as Sent;
const occurrences = (haystack: string, needle: string) => haystack.split(needle).length - 1;

describe("unsubscribe links in non-essential email", () => {
  it.each(senders)("%s sends the one-click headers and one footer link with Yuyu's own design", async (_label, send) => {
    await send(null, links);
    const message = sent();
    expect(message.headers).toEqual({ "List-Unsubscribe": `<${links.oneClickUrl}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" });
    expect(occurrences(message.html, token)).toBe(1);
    expect(message.html).toContain(`href="${links.preferencesUrl}"`);
    expect(message.text).toContain(links.preferencesUrl);
    // The one-click address is for mail apps (POST), not for people.
    expect(message.html).not.toContain("/api/email/unsubscribe");
  });

  it.each(senders.filter(([label]) => label !== "broadcast"))("%s adds Yuyu's line under a layout without {{unsubscribeUrl}}", async (_label, send) => {
    await send("org_1", links);
    const message = sent();
    expect(message.html).toContain('id="org-layout"');
    expect(occurrences(message.html, token)).toBe(1);
    expect(message.html).toContain("Don't want these emails?");
    expect(message.headers?.["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
  });

  it.each(senders.filter(([label]) => label !== "broadcast"))("%s uses the layout's own link when it places {{unsubscribeUrl}}", async (_label, send) => {
    mocks.layout.html = OWN_LINK_LAYOUT;
    await send("org_1", links);
    const message = sent();
    expect(message.html).toContain(`<a href="${links.preferencesUrl}">Stop these</a>`);
    expect(message.html).not.toContain("Don't want these emails?");
    expect(occurrences(message.html, token)).toBe(1);
  });

  it("uses the link in every Standard layout preset without adding another", async () => {
    mocks.layout.html = standardLayoutPreset().html;
    await senders[2]![1]("org_1", links);
    expect(occurrences(sent().html, token)).toBe(1);
    expect(sent().html).not.toContain("Don't want these emails?");
  });

  it.each(senders)("%s goes out without links or headers when none can be made", async (_label, send) => {
    await send("org_1", null);
    const message = sent();
    expect(message.headers).toBeUndefined();
    expect(message.html).not.toMatch(/unsubscribe/i);
    expect(message.text).not.toMatch(/unsubscribe/i);
  });

  it("never puts unsubscribe links on a ticket", async () => {
    mocks.layout.html = OWN_LINK_LAYOUT;
    await sendRSVPConfirmation({ ...base, organisationId: "org_1", status: RsvpStatus.CONFIRMED, checkInToken: "ticket-token" });
    const message = sent();
    expect(message.headers).toBeUndefined();
    expect(message.html).not.toMatch(/unsubscribe|Stop these/i);
  });
});
