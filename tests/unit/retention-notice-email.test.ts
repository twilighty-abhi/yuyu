import { describe, expect, it } from "vitest";
import { asRetentionNoticePayload, buildRetentionNoticeEmail, RETENTION_NOTICE_MAX_ITEMS } from "@/lib/email/retentionNotice";

describe("retention notice email", () => {
  const payload = { to: "owner@example.org", userId: "user_1", organisationId: "org_1", noticeBatch: "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed", items: [{ title: "Spring meetup", date: "3 Jun 2027", what: "Guests' personal details" }], more: 0 };

  it("accepts only a well-formed, bounded payload", () => {
    expect(asRetentionNoticePayload(payload)).toEqual(payload);
    expect(asRetentionNoticePayload({ ...payload, items: [] })).toBeNull();
    expect(asRetentionNoticePayload({ ...payload, to: "" })).toBeNull();
    expect(asRetentionNoticePayload({ ...payload, noticeBatch: undefined })).toBeNull();
    expect(asRetentionNoticePayload({ ...payload, items: [{ title: "x", date: "3 Jun 2027" }] })).toBeNull();
    expect(asRetentionNoticePayload({ ...payload, items: Array.from({ length: RETENTION_NOTICE_MAX_ITEMS + 1 }, () => payload.items[0]) })).toBeNull();
    expect(asRetentionNoticePayload({ ...payload, more: -3 })).toMatchObject({ more: 0 });
    expect(asRetentionNoticePayload(null)).toBeNull();
  });

  it("escapes organiser text, links to the organisation's settings and counts what it leaves out", () => {
    const email = buildRetentionNoticeEmail({
      organisationName: "Makers & Co",
      organisationSlug: "makers",
      items: [{ title: "<script>alert(1)</script>", date: "3 Jun 2027", what: "Registration answers" }],
      more: 4,
    });
    expect(email.subject).toBe("Guests' personal details will be removed from Makers & Co events");
    expect(email.html).not.toContain("<script>");
    expect(email.html).toContain("&lt;script&gt;");
    expect(email.html).toContain("/dashboard/makers/settings#retention");
    expect(email.text).toContain("- <script>alert(1)</script>: registration answers from 3 Jun 2027");
    expect(email.text).toContain("And 4 more.");
  });
});
