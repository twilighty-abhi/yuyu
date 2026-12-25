import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/instanceBranding", () => ({ peekInstanceBranding: () => ({ name: "Yuyu" }) }));
vi.mock("@/lib/email/brand", () => ({ emailBrandHeader: () => "", emailFooterHtml: () => "", emailSenderName: () => "Yuyu" }));
vi.mock("@/lib/email/transporter", () => ({ getEmailTransport: vi.fn(), assertEmailAccepted: vi.fn() }));

import { buildMfaLockoutNoticeEmail, isMfaLockoutSurface } from "@/lib/email/securityNotice";

describe("second-factor lockout notice", () => {
  it("tells the owner a password was used only when the codes came from sign-in", () => {
    const signIn = buildMfaLockoutNoticeEmail("sign_in");
    expect(signIn.text).toContain("entered your correct password");
    expect(signIn.text).toContain("Reset your password");

    for (const [surface, action] of [
      ["super_admin_step_up", "opening the super-admin area"],
      ["disable_mfa", "turning off two-step verification"],
      ["regenerate_recovery_codes", "replacing your recovery codes"],
      ["delete_account", "deleting your account"],
    ] as const) {
      const email = buildMfaLockoutNoticeEmail(surface);
      expect(email.text).toContain(action);
      expect(email.text).toContain("already signed in");
      expect(email.text).toContain("Sign out everywhere");
      expect(email.text).not.toContain("correct password");
    }
  });

  it("holds no link and accepts only known surfaces", () => {
    for (const surface of ["sign_in", "disable_mfa"] as const) {
      const { text, html } = buildMfaLockoutNoticeEmail(surface);
      expect(`${text}${html}`).not.toMatch(/https?:|href=/);
    }
    expect(isMfaLockoutSurface("regenerate_recovery_codes")).toBe(true);
    expect(isMfaLockoutSurface("other")).toBe(false);
    expect(isMfaLockoutSurface(undefined)).toBe(false);
  });
});
