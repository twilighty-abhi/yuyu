import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ sendMail: vi.fn(), availability: { apple: true, google: true }, fail: false }));
vi.mock("@/lib/email/transporter", () => ({
  getEmailTransport: vi.fn().mockResolvedValue({ transporter: { sendMail: mocks.sendMail }, from: "Yuyu <noreply@example.test>" }),
}));
// The real opt-in check (Organisation.walletPassesEnabled) is covered in
// tests/integration/wallet-passes.db.test.ts; here only "org-on" opted in.
vi.mock("@/lib/wallet/settings", () => ({
  getOrganisationWalletAvailability: vi.fn(async (organisationId: string | null | undefined) => {
    if (mocks.fail) throw new Error("database down");
    return organisationId === "org-on" ? mocks.availability : { apple: false, google: false };
  }),
}));
vi.mock("@/lib/emailTemplates/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/emailTemplates/store")>()),
  organisationEmail: vi.fn(async () => null),
}));

import { RsvpStatus } from "@prisma/client";
import { sendRSVPConfirmation } from "@/lib/email";
import { childTicketsBlock, walletButtonsBlock } from "@/lib/emailTemplates/blocks";
import { composeTemplatedEmail, type LayoutContext } from "@/lib/emailTemplates/render";
import { sampleValues, variablesFor } from "@/lib/emailTemplates/catalog";

const context: LayoutContext = {
  organisation: "Riverside Makers",
  organisationUrl: "https://events.example.org/riverside",
  organisationLogoUrl: null,
  platformName: "Yuyu Events",
  platformHeader: "<div>HEADER</div>",
  platformFooter: "FOOTER",
  accentColor: "#0055aa",
};

const lastMessage = () => mocks.sendMail.mock.calls.at(-1)?.[0] as { html: string; text: string };

describe("wallet buttons in the confirmation email", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.availability = { apple: true, google: true };
    mocks.fail = false;
  });

  it("adds both wallet links for a confirmed ticket and each confirmed child", async () => {
    await sendRSVPConfirmation({ organisationId: "org-on",
      to: "parent@example.test",
      eventTitle: "Family workshop",
      status: RsvpStatus.CONFIRMED,
      checkInToken: "parent-token",
      children: [
        { name: "Kiran", status: RsvpStatus.CONFIRMED, checkInToken: "kid-one" },
        { name: "Meera", status: RsvpStatus.WAITLISTED, checkInToken: "kid-two" },
      ],
    });
    const { html, text } = lastMessage();
    for (const token of ["parent-token", "kid-one"]) {
      expect(html).toContain(`/api/ticket/${token}/wallet/apple`);
      expect(html).toContain(`/api/ticket/${token}/wallet/google`);
      expect(text).toContain(`/api/ticket/${token}/wallet/apple`);
    }
    // A child who isn't confirmed gets no pass.
    expect(html).not.toContain("/api/ticket/kid-two/wallet");
    expect(html).toContain("Add to Apple Wallet");
    expect(html).toContain("Save to Google Wallet");
  });

  it("shows only the wallets the instance has set up", async () => {
    mocks.availability = { apple: false, google: true };
    await sendRSVPConfirmation({ organisationId: "org-on", to: "a@example.test", eventTitle: "Meetup", status: RsvpStatus.CONFIRMED, checkInToken: "tok-1" });
    expect(lastMessage().html).not.toContain("wallet/apple");
    expect(lastMessage().html).toContain("/api/ticket/tok-1/wallet/google");
  });

  it("adds nothing for waitlisted or pending registrations, without wallets, or when settings can't be read", async () => {
    await sendRSVPConfirmation({ organisationId: "org-on", to: "a@example.test", eventTitle: "Meetup", status: RsvpStatus.WAITLISTED, checkInToken: "tok-2" });
    expect(lastMessage().html).not.toContain("/wallet/");
    await sendRSVPConfirmation({ organisationId: "org-on", to: "a@example.test", eventTitle: "Meetup", status: RsvpStatus.PENDING_APPROVAL, checkInToken: "tok-3" });
    expect(lastMessage().html).not.toContain("/wallet/");
    mocks.availability = { apple: false, google: false };
    await sendRSVPConfirmation({ organisationId: "org-on", to: "a@example.test", eventTitle: "Meetup", status: RsvpStatus.CONFIRMED, checkInToken: "tok-4" });
    expect(lastMessage().html).not.toContain("/wallet/");
    mocks.availability = { apple: true, google: true };
    mocks.fail = true;
    await sendRSVPConfirmation({ organisationId: "org-on", to: "a@example.test", eventTitle: "Meetup", status: RsvpStatus.CONFIRMED, checkInToken: "tok-5" });
    expect(mocks.sendMail).toHaveBeenCalledTimes(4);
    expect(lastMessage().html).not.toContain("/wallet/");
  });

  it("adds nothing for an organisation that hasn't turned wallet passes on", async () => {
    await sendRSVPConfirmation({ organisationId: "org-off", to: "a@example.test", eventTitle: "Meetup", status: RsvpStatus.CONFIRMED, checkInToken: "tok-6" });
    expect(lastMessage().html).not.toContain("/wallet/");
    expect(lastMessage().text).not.toContain("/wallet/");
    await sendRSVPConfirmation({ to: "a@example.test", eventTitle: "Meetup", status: RsvpStatus.CONFIRMED, checkInToken: "tok-7" });
    expect(lastMessage().html).not.toContain("/wallet/");
  });
});

describe("wallet buttons in organisation email templates", () => {
  const apple = "https://events.example.org/api/ticket/secret-ticket/wallet/apple";
  const google = "https://events.example.org/api/ticket/secret-ticket/wallet/google";

  it("offers {{walletButtons}} on the confirmation and crew emails only", () => {
    expect(variablesFor("registration-confirmed").map((variable) => variable.name)).toContain("walletButtons");
    expect(variablesFor("crew-ticket").map((variable) => variable.name)).toContain("walletButtons");
    expect(variablesFor("registration-waitlisted").map((variable) => variable.name)).not.toContain("walletButtons");
  });

  it("renders escaped, absolute links, and nothing when no wallet applies", () => {
    expect(walletButtonsBlock({})).toBe("");
    expect(walletButtonsBlock({ appleUrl: "javascript:alert(1)" })).toBe("");
    const block = walletButtonsBlock({ appleUrl: `${apple}?a=1&b=2`, googleUrl: google });
    expect(block).toContain("a=1&amp;b=2");
    expect(block).toContain(google);
    expect(childTicketsBlock([{ name: "Kiran", status: "Confirmed", url: "https://events.example.org/ticket/kid", wallet: { appleUrl: apple } }])).toContain("Add to Apple Wallet");
  });

  it("sends the Standard preset with the wallet buttons as private links", () => {
    const email = composeTemplatedEmail({
      kind: "registration-confirmed",
      content: null,
      layout: null,
      context,
      values: { ...sampleValues("registration-confirmed"), walletButtons: walletButtonsBlock({ appleUrl: apple, googleUrl: google }) },
    });
    expect(email).not.toBeNull();
    expect(email!.html).toContain(apple);
    expect(email!.html).toContain(google);
    // Without wallets the same preset sends without them.
    const plain = composeTemplatedEmail({ kind: "registration-confirmed", content: null, layout: null, context, values: { ...sampleValues("registration-confirmed"), walletButtons: "" } });
    expect(plain!.html).not.toContain("/wallet/");
  });
});
