import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EventPrivacyType, EventStatus } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ prisma: {} }));

import {
  ANNOUNCEMENT_BLOCK_MESSAGES,
  FOLLOW_CONFIRM_TTL_MS,
  FOLLOW_SOURCES,
  announcementBlock,
  announcementStillDeliverable,
  followConfirmPath,
  generateFollowToken,
  hashFollowToken,
  isFollowSource,
  isFollowTokenShape,
  type AnnouncementEvent,
} from "@/lib/followers/rules";
import { buildFollowerConfirmEmail, buildFollowerNewEventEmail } from "@/lib/email/followers";
import { OUTBOX_KIND_CATEGORIES, isOptOutKind } from "@/lib/email/categories";
import { BULK_OUTBOX_KINDS, OUTBOX_KINDS_ADDED_AFTER_1_1 } from "@/lib/outbox";

/*
 * Follow an organisation (docs/FOLLOWERS.md): the pure rules, the built-in
 * emails and how the two email kinds are wired into the outbox. Data,
 * authorisation and concurrency are in
 * tests/integration/organisation-followers.db.test.ts.
 */

const NOW = new Date("2031-05-01T12:00:00.000Z");

function event(overrides: Partial<AnnouncementEvent> = {}): AnnouncementEvent {
  return {
    status: EventStatus.PUBLISHED,
    privacyType: EventPrivacyType.PUBLIC,
    listedPublicly: false,
    pageReleased: true,
    endDateTime: new Date("2031-06-01T12:00:00.000Z"),
    followersNotifiedAt: null,
    ...overrides,
  };
}

describe("follow confirmation tokens", () => {
  it("are 256 random bits, stored only as a SHA-256 digest", () => {
    const a = generateFollowToken();
    const b = generateFollowToken();
    expect(a.raw).not.toBe(b.raw);
    expect(isFollowTokenShape(a.raw)).toBe(true);
    expect(Buffer.from(a.raw, "base64url")).toHaveLength(32);
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(a.hash).toBe(hashFollowToken(a.raw));
    expect(a.hash).not.toContain(a.raw);
  });

  it("refuses anything that is not a token before any lookup", () => {
    for (const value of [null, undefined, 42, "", "short", "A".repeat(42), "A".repeat(44), `${"A".repeat(42)}=`, `${"A".repeat(42)}/`]) {
      expect(isFollowTokenShape(value)).toBe(false);
    }
  });

  it("put the token only in the confirmation page path", () => {
    const { raw } = generateFollowToken();
    expect(followConfirmPath(raw)).toBe(`/follow/confirm/${raw}`);
  });

  it("expire after seven days", () => {
    expect(FOLLOW_CONFIRM_TTL_MS).toBe(7 * 24 * 60 * 60_000);
  });
});

describe("follow sources", () => {
  it("match the CHECK in the migration", () => {
    const sql = readFileSync(join(process.cwd(), "prisma/migrations/20270206180100_organisation_followers/migration.sql"), "utf8");
    for (const source of FOLLOW_SOURCES) expect(sql).toContain(`'${source}'`);
    expect(isFollowSource("organisation_page")).toBe(true);
    expect(isFollowSource("api")).toBe(false);
  });
});

describe("which events may be announced to followers", () => {
  it("allows a live, released, listed event that has not ended", () => {
    expect(announcementBlock(event(), NOW)).toBeNull();
    expect(announcementBlock(event({ privacyType: EventPrivacyType.APPROVAL_REQUIRED, listedPublicly: true }), NOW)).toBeNull();
  });

  it.each([
    ["a draft", { status: EventStatus.DRAFT }, "not-live"],
    ["a hidden event", { status: EventStatus.HIDDEN }, "not-live"],
    ["a cancelled event", { status: EventStatus.CANCELLED }, "not-live"],
    ["an unreleased page", { pageReleased: false }, "not-live"],
    ["an event without a page row", { pageReleased: null }, "not-live"],
    ["an invite-only event", { privacyType: EventPrivacyType.INVITE_ONLY }, "not-listed"],
    ["a hidden-link event", { privacyType: EventPrivacyType.HIDDEN_LINK }, "not-listed"],
    ["an unlisted approval event", { privacyType: EventPrivacyType.APPROVAL_REQUIRED, listedPublicly: false }, "not-listed"],
    ["an event that has ended", { endDateTime: NOW }, "ended"],
    ["an event already announced", { followersNotifiedAt: new Date("2031-04-01T00:00:00.000Z") }, "already-sent"],
  ] as const)("refuses %s", (_label, overrides, block) => {
    expect(announcementBlock(event(overrides), NOW)).toBe(block);
    expect(ANNOUNCEMENT_BLOCK_MESSAGES[block]).toBeTruthy();
  });

  it("lets a queued email go out after the marker is set, but not once the event stops qualifying", () => {
    const { followersNotifiedAt: _unused, ...rest } = event();
    void _unused;
    expect(announcementStillDeliverable(rest, NOW)).toBe(true);
    expect(announcementStillDeliverable({ ...rest, privacyType: EventPrivacyType.INVITE_ONLY }, NOW)).toBe(false);
    expect(announcementStillDeliverable({ ...rest, status: EventStatus.HIDDEN }, NOW)).toBe(false);
    expect(announcementStillDeliverable({ ...rest, endDateTime: new Date("2031-04-30T00:00:00.000Z") }, NOW)).toBe(false);
  });
});

describe("follower emails", () => {
  it("are categorised: the confirmation is essential, the announcement can be unsubscribed from", () => {
    expect(OUTBOX_KIND_CATEGORIES["follower-confirm"]).toBe("essential");
    expect(OUTBOX_KIND_CATEGORIES["follower-new-event"]).toBe("org_announcements");
    expect(isOptOutKind("follower-new-event")).toBe(true);
    expect(isOptOutKind("follower-confirm")).toBe(false);
    expect(BULK_OUTBOX_KINDS).toContain("follower-new-event");
    expect(BULK_OUTBOX_KINDS).not.toContain("follower-confirm");
    expect(OUTBOX_KINDS_ADDED_AFTER_1_1).toEqual(expect.arrayContaining(["follower-confirm", "follower-new-event"]));
  });

  it("delete the confirmation (a capability) after delivery", () => {
    const outbox = readFileSync(join(process.cwd(), "lib/outbox.ts"), "utf8");
    const capabilities = outbox.slice(outbox.indexOf("function containsCapability"), outbox.indexOf("function messageId"));
    expect(capabilities).toContain('"follower-confirm"');
    expect(capabilities).not.toContain('"follower-new-event"');
  });

  it("escape organisation and event values in the built-in confirmation", () => {
    const email = buildFollowerConfirmEmail({ organisationName: "Makers <b>&</b>", organisationPath: "/makers", confirmPath: `/follow/confirm/${"A".repeat(43)}` });
    expect(email.html).toContain("Makers &lt;b&gt;&amp;&lt;/b&gt;");
    expect(email.html).not.toContain("<b>&</b>");
    expect(email.html).toContain(`/follow/confirm/${"A".repeat(43)}`);
    expect(email.text).toContain("ignore this email");
    expect(email.subject).not.toMatch(/[\r\n]/);
  });

  it("give the event details and the public page in the built-in announcement, never a private link", () => {
    const email = buildFollowerNewEventEmail({
      organisationName: "Riverside Makers",
      organisationPath: "/riverside",
      eventTitle: "Launch <night>\nBcc: x@example.test",
      eventPath: "/riverside/launch",
      startDateTime: new Date("2031-06-01T10:00:00.000Z"),
      endDateTime: new Date("2031-06-01T12:00:00.000Z"),
      timezone: "UTC",
      location: "Hall A",
    });
    expect(email.subject).not.toMatch(/[\r\n]/);
    expect(email.html).toContain("Launch &lt;night&gt;");
    expect(email.html).toContain("/riverside/launch");
    expect(email.html).toContain("Hall A");
    expect(email.html).not.toMatch(/ticket|token/i);
    expect(email.text).toContain("You're getting this because you follow Riverside Makers.");
  });
});

describe("publishing", () => {
  it("never emails followers unless the organiser ticks the box", () => {
    // Publish lives in the shared core path (roadmap 7.1); the action wraps it.
    const source = readFileSync(join(process.cwd(), "lib/core/events.ts"), "utf8");
    expect(source).toContain("notifyFollowers: z.boolean().optional()");
    expect(source).toContain("if (parsed.data.notifyFollowers && actor.kind === \"user\")");
    const button = readFileSync(join(process.cwd(), "components/event/PublishEventButton.tsx"), "utf8");
    expect(button).toContain("useState(false)");
  });
});
