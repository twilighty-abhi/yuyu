import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ prisma: {} }));

import {
  buildAccountDeletionScheduledEmail,
  buildCrewRemovedNoticeEmail,
  buildEmailChangedNoticeEmail,
  buildEmailChangeVerificationEmail,
  buildMemberAccessNoticeEmail,
  formatDeletionDate,
  maskEmailAddress,
} from "@/lib/email/accountLifecycle";
import {
  ACCOUNT_LIFECYCLE_CAPABILITY_KINDS,
  ACCOUNT_LIFECYCLE_OUTBOX_KINDS,
  asAccountDeletionScheduledPayload,
  asCrewRemovedNoticePayload,
  asEmailChangedNoticePayload,
  asEmailChangeVerificationPayload,
  asMemberAccessNoticePayload,
} from "@/lib/accountLifecycleMail";
import { emailCategoryOf } from "@/lib/email/categories";
import { ACCOUNT_OUTBOX_KINDS, BULK_OUTBOX_KINDS, OUTBOX_KINDS_ADDED_AFTER_1_1 } from "@/lib/outbox";

/* Account deletion and email change emails (docs/ACCOUNT_DELETION.md). */

const deleteAt = new Date("2027-01-08T14:30:00.000Z");

describe("account lifecycle emails", () => {
  it("says when the account goes, in UTC, with the keep link", () => {
    // ICU versions differ on the comma after the weekday.
    expect(formatDeletionDate(deleteAt)).toMatch(/^Friday,? 8 January 2027 at 14:30 UTC$/);
    const email = buildAccountDeletionScheduledEmail({ keepUrl: "https://events.example.test/keep-account?token=abc", deleteAt, startedBySupport: false }, "Yuyu");
    expect(email.subject).toContain("8 January 2027");
    expect(email.text).toContain("https://events.example.test/keep-account?token=abc");
    expect(email.html).toContain("Keep my account");
    expect(email.text).toContain("You asked us");
    expect(buildAccountDeletionScheduledEmail({ keepUrl: "https://x.test/k", deleteAt, startedBySupport: true }, "Yuyu").text).toContain("support request");
  });

  it("escapes values in HTML and never carries an unsubscribe link", () => {
    const email = buildCrewRemovedNoticeEmail({ eventTitle: "<script>Fair</script>", role: "Lead & host", crewUrl: "https://x.test/crew" }, "Yuyu");
    expect(email.html).not.toContain("<script>");
    expect(email.html).toContain("&lt;script&gt;");
    expect(email.text).toContain("(role: Lead & host)");
    expect(`${email.text}${email.html}`.toLowerCase()).not.toContain("unsubscribe");
  });

  it("masks the new address in the notice to the old one", () => {
    expect(maskEmailAddress("person@example.org")).toBe("p•••@example.org");
    expect(maskEmailAddress("broken")).toBe("a new address");
    const notice = buildEmailChangedNoticeEmail({ maskedNewEmail: maskEmailAddress("person@example.org") }, "Yuyu");
    expect(notice.text).toContain("p•••@example.org");
    expect(notice.text).not.toContain("person@");
    expect(`${notice.text}${notice.html}`).not.toMatch(/href=/);
    expect(buildEmailChangeVerificationEmail({ confirmUrl: "https://x.test/confirm-email?token=t" }, "Yuyu").text).toContain("expires in 1 hour");
  });

  it("tells the new address that an existing account asked for it, and to ignore the email otherwise", () => {
    const email = buildEmailChangeVerificationEmail({ confirmUrl: "https://x.test/confirm-email?token=t" }, "Yuyu");
    for (const body of [email.text, email.html]) {
      expect(body).toContain("existing Yuyu account asked to use this address");
      expect(body).toContain("If that was not you, ignore this email and do not confirm");
      expect(body).toContain("signed in to that account");
      expect(body).toContain("works only for the account that asked");
    }
    // Nothing identifies the account that asked: the builder is never given its address.
    expect(email.text.match(/@/g)).toBeNull();
  });

  it("validates payloads strictly", () => {
    expect(asAccountDeletionScheduledPayload({ to: "a@example.test", userId: "u1", keepUrl: "https://x.test/k", deleteAt: deleteAt.toISOString(), startedBySupport: false })).not.toBeNull();
    expect(asAccountDeletionScheduledPayload({ to: "a@example.test", userId: "u1", keepUrl: "javascript:alert(1)", deleteAt: deleteAt.toISOString(), startedBySupport: false })).toBeNull();
    expect(asAccountDeletionScheduledPayload({ to: "a@example.test", userId: "u1", keepUrl: "https://x.test/k", deleteAt: "soon", startedBySupport: false })).toBeNull();
    expect(asEmailChangeVerificationPayload({ to: "nope", userId: "u1", confirmUrl: "https://x.test/c", expiresAt: deleteAt.toISOString() })).toBeNull();
    expect(asEmailChangedNoticePayload({ to: "a@example.test", maskedNewEmail: "a•••@example.test" })).not.toBeNull();
    expect(asCrewRemovedNoticePayload({ to: "a@example.test", userId: "u", organisationId: "o", eventId: "e", role: "x".repeat(201) })).toBeNull();
    expect(asCrewRemovedNoticePayload(null)).toBeNull();
  });

  it("tells owners what stopped after a member lost access, with counts only", () => {
    const base = { organisationName: "<b>Makers</b>", reason: "removed" as const, dashboardUrl: "https://x.test/dashboard/makers", integrationsDisconnected: 0, webhooksPaused: 0, coOrganiserGrantsToReview: 0, apiClientsKept: 0 };
    const all = buildMemberAccessNoticeEmail({ ...base, integrationsDisconnected: 1, webhooksPaused: 2, coOrganiserGrantsToReview: 3, apiClientsKept: 1 }, "Yuyu");
    expect(all.text).toContain("A member was removed from <b>Makers</b>.");
    expect(all.text).toContain("1 connected integration account was disconnected");
    expect(all.text).toContain("2 webhooks were paused");
    expect(all.text).toContain("3 co-organisers invited by that member still have access");
    expect(all.text).toContain("Nothing was removed");
    expect(all.text).toContain("1 API client created by that member is still active");
    expect(all.text).toContain("https://x.test/dashboard/makers");
    expect(all.html).not.toContain("<b>Makers</b>");
    expect(`${all.text}${all.html}`.toLowerCase()).not.toContain("unsubscribe");
    const one = buildMemberAccessNoticeEmail({ ...base, reason: "role_changed", webhooksPaused: 1 }, "Yuyu");
    expect(one.subject).toBe("Check what was stopped in <b>Makers</b>");
    expect(one.text).toContain("took permissions away from one or more members. They are still members.");
    expect(one.text).toContain("1 webhook was paused");
    expect(`${one.subject}${one.text}`).not.toMatch(/former/i);
    expect(buildMemberAccessNoticeEmail({ ...base, reason: "role_changed", coOrganiserGrantsToReview: 2 }, "Yuyu").text).toContain("2 co-organisers invited by those members still have access");
    expect(one.text).not.toContain("integration account");
    expect(one.text).not.toContain("co-organiser");
    expect(buildMemberAccessNoticeEmail({ ...base, reason: "left", webhooksPaused: 1 }, "Yuyu").text).toContain("A member left <b>Makers</b>.");
    expect(buildMemberAccessNoticeEmail({ ...base, reason: "account_deleted", webhooksPaused: 1 }, "Yuyu").text).toContain("deleted their Yuyu account");

    const payload = { to: "a@example.test", userId: "u", organisationId: "o", reason: "left", integrationsDisconnected: 1, webhooksPaused: 0, coOrganiserGrantsToReview: 0, apiClientsKept: 0 };
    expect(asMemberAccessNoticePayload(payload)).toEqual(payload);
    expect(asMemberAccessNoticePayload({ ...payload, reason: "other" })).toBeNull();
    expect(asMemberAccessNoticePayload({ ...payload, webhooksPaused: -1 })).toBeNull();
    expect(asMemberAccessNoticePayload({ ...payload, webhooksPaused: "2" })).toBeNull();
    expect(asMemberAccessNoticePayload({ ...payload, to: "nope" })).toBeNull();
  });

  it("categorises every kind as essential, queues link kinds first and never as bulk", () => {
    for (const kind of ACCOUNT_LIFECYCLE_OUTBOX_KINDS) {
      expect(emailCategoryOf(kind), kind).toBe("essential");
      expect(OUTBOX_KINDS_ADDED_AFTER_1_1).toContain(kind);
      expect(BULK_OUTBOX_KINDS).not.toContain(kind);
    }
    for (const kind of ACCOUNT_LIFECYCLE_CAPABILITY_KINDS) expect(ACCOUNT_OUTBOX_KINDS).toContain(kind);
  });
});
