import { describe, expect, it } from "vitest";
import { chromeFor } from "@/components/chrome/ChromeSwitch";

describe("chromeFor", () => {
  it("gives the bearer capability pages Yuyu's site chrome (header, main landmark and page gutter)", () => {
    expect(chromeFor("/ticket/abc")).toBe("site");
    // The team management page renders no chrome of its own (docs/TEAMS.md).
    expect(chromeFor("/team/abc")).toBe("site");
    // The attendance confirmation form ("Are you still coming?") sits in the site chrome too.
    expect(chromeFor("/attend/abc")).toBe("site");
    // The email preferences page from the link in organiser emails.
    expect(chromeFor("/email/preferences/u1.abc")).toBe("site");
  });

  it("leaves organiser-context and app pages to their own layouts", () => {
    expect(chromeFor("/smoke-org/hack/team/abc")).toBe("own");
    expect(chromeFor("/account/teams/abc")).toBe("own");
    expect(chromeFor("/dashboard/org")).toBe("own");
    expect(chromeFor("/teams")).toBe("own");
  });

  it("prints event-group passes without the site header and footer", () => {
    expect(chromeFor("/pass/abc")).toBe("site");
    expect(chromeFor("/pass/manage/abc")).toBe("site");
    expect(chromeFor("/pass/print/abc.def")).toBe("own");
  });

  it("shows call-for-speakers manage links with the site chrome", () => {
    expect(chromeFor("/proposal/" + "p".repeat(43))).toBe("site");
  });

  it("runs \"Now and next\" display links as a full-screen kiosk without the site chrome", () => {
    expect(chromeFor("/display/" + "d".repeat(43))).toBe("own");
    expect(chromeFor("/acme/launch/now")).toBe("own");
  });
});
