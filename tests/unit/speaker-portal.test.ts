import { describe, expect, it } from "vitest";
import { EventPermission } from "@prisma/client";
import {
  SLIDES_CHUNK_BYTES,
  SLIDES_MAX_BYTES,
  SLIDES_MAX_CHUNKS,
  SPEAKER_PORTAL_DAYS_AFTER_EVENT,
  accountSpeakingPath,
  canConfirmSpeakerSession,
  finishSlidesSchema,
  isSlidesUploadId,
  isSpeakerPortalTokenShape,
  isSpeakerTicketAttendeeKey,
  looksLikePdf,
  safeSlidesFileName,
  setSpeakerEmailSchema,
  slidesChunkCount,
  slidesChunkSchema,
  speakerAccessStatus,
  speakerPortalClosesAt,
  speakerPortalOpen,
  speakerPortalPath,
  speakerProfileComplete,
  speakerProfileSubmissionSchema,
  speakerProgressSteps,
  speakerTicketAttendeeKey,
} from "@/lib/speakerPortal";
import { generateSpeakerPortalToken, hashSpeakerPortalToken } from "@/lib/speakerPortalToken";
import { isIssuedTicket, takesCapacity } from "@/lib/registrationKinds";
import { guestRegistrationAction } from "@/lib/guestData/rules";
import { ACCOUNT_TABS, accountTabsFor, isAccountTabActive } from "@/components/account/accountTabs";
import { hasMobileOrganiserPermission } from "@/lib/mobile/permissions";
import { ORG_PERMISSIONS_COVERING_GRANT } from "@/lib/permissionCatalogue";
import { asSpeakerPortalInvitePayload, asSpeakerShareKitPayload, isSpeakerPortalOutboxKind, SPEAKER_PORTAL_OUTBOX_KINDS } from "@/lib/speakerPortalOutbox";
import { OUTBOX_KINDS_ADDED_AFTER_1_1 } from "@/lib/outbox";
import { emailCategoryOf } from "@/lib/email/categories";
import { shareKitEmailRecipient } from "@/lib/shareKits";
import { buildSpeakerPortalInviteEmail, buildSpeakerShareKitEmail } from "@/lib/email/speakerPortal";

const DAY = 86_400_000;

describe("speaker portal links", () => {
  it("are 256 random bits in base64url, stored only as a hex SHA-256 digest", () => {
    const first = generateSpeakerPortalToken();
    const second = generateSpeakerPortalToken();
    expect(first.raw).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(first.raw).not.toBe(second.raw);
    expect(first.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(first.hash).toBe(hashSpeakerPortalToken(first.raw));
    expect(first.hash).not.toContain(first.raw);
  });

  it("are shape-checked before any lookup", () => {
    expect(isSpeakerPortalTokenShape("A".repeat(43))).toBe(true);
    for (const value of ["", "A".repeat(42), "A".repeat(44), `${"A".repeat(42)}!`, null, 42, undefined]) expect(isSpeakerPortalTokenShape(value)).toBe(false);
  });

  it("build their paths without anything but the token", () => {
    expect(speakerPortalPath("abc_DEF-123")).toBe("/speaker/abc_DEF-123");
    expect(accountSpeakingPath("spk1")).toBe("/account/speaking/spk1");
  });

  it("work until the portal closes, a fixed time after the event ends", () => {
    const end = new Date("2031-03-14T18:00:00.000Z");
    expect(speakerPortalOpen(end, new Date(end.getTime() + SPEAKER_PORTAL_DAYS_AFTER_EVENT * DAY))).toBe(true);
    expect(speakerPortalOpen(end, new Date(end.getTime() + SPEAKER_PORTAL_DAYS_AFTER_EVENT * DAY + 1))).toBe(false);
    expect(speakerPortalClosesAt(end).toISOString()).toBe("2031-04-13T18:00:00.000Z");
  });
});

describe("speaker progress", () => {
  it("names each access state", () => {
    expect(speakerAccessStatus({ email: null, hasLink: false, invitedAt: null, lastOpenedAt: null })).toBe("no_email");
    expect(speakerAccessStatus({ email: "a@example.test", hasLink: false, invitedAt: null, lastOpenedAt: null })).toBe("not_invited");
    expect(speakerAccessStatus({ email: "a@example.test", hasLink: true, invitedAt: new Date(), lastOpenedAt: null })).toBe("invited");
    expect(speakerAccessStatus({ email: "a@example.test", hasLink: true, invitedAt: new Date(), lastOpenedAt: new Date() })).toBe("opened");
    expect(speakerAccessStatus({ email: "a@example.test", hasLink: false, invitedAt: new Date(), lastOpenedAt: new Date() })).toBe("access_off");
  });

  it("counts a profile complete with a name, headline, bio and photo", () => {
    const full = { name: "Ada", headline: "Engineer", bioText: "Builds things.", photoUrl: "/api/uploads/x.webp" };
    expect(speakerProfileComplete(full)).toBe(true);
    expect(speakerProfileComplete({ ...full, headline: " " })).toBe(false);
    expect(speakerProfileComplete({ ...full, bioText: "" })).toBe(false);
    expect(speakerProfileComplete({ ...full, photoUrl: null })).toBe(false);
  });

  it("shows invited, opened, profile, slides and confirmed, counting sessions", () => {
    const steps = speakerProgressSteps({ invited: true, opened: true, profileComplete: false, sessions: 2, slides: 1, confirmed: 2 });
    expect(steps.map((step) => [step.key, step.done, step.detail ?? null])).toEqual([
      ["invited", true, null],
      ["opened", true, null],
      ["profile", false, null],
      ["slides", false, "1 of 2"],
      ["confirmed", true, "2 of 2"],
    ]);
    // Nothing to confirm or upload without a session.
    const none = speakerProgressSteps({ invited: false, opened: false, profileComplete: true, sessions: 0, slides: 0, confirmed: 0 });
    expect(none.filter((step) => step.done).map((step) => step.key)).toEqual(["profile"]);
  });
});

describe("speaker sessions and tickets", () => {
  const now = new Date("2031-03-14T12:00:00.000Z");

  it("confirm and ticket only until the event ends, never on a cancelled event", () => {
    expect(canConfirmSpeakerSession({ status: "PUBLISHED", endDateTime: new Date(now.getTime() + 1) }, now)).toBe(true);
    expect(canConfirmSpeakerSession({ status: "DRAFT", endDateTime: new Date(now.getTime() + DAY).toISOString() }, now)).toBe(true);
    expect(canConfirmSpeakerSession({ status: "PUBLISHED", endDateTime: now }, now)).toBe(false);
    expect(canConfirmSpeakerSession({ status: "CANCELLED", endDateTime: new Date(now.getTime() + DAY) }, now)).toBe(false);
  });

  it("key a ticket to the speaker, never to an address", () => {
    expect(speakerTicketAttendeeKey("spk123")).toBe("speaker:spk123");
    expect(isSpeakerTicketAttendeeKey("speaker:spk123")).toBe(true);
    expect(isSpeakerTicketAttendeeKey("guest:a@example.test")).toBe(false);
  });

  it("keep speaker tickets out of capacity and the guest flows, like crew and staff passes", () => {
    expect(takesCapacity).toEqual({ isCrew: false, sponsorId: null, speakerId: null });
    expect(isIssuedTicket({ speakerId: "spk1" })).toBe(true);
    expect(isIssuedTicket({ isCrew: false, sponsorId: null, speakerId: null })).toBe(false);
    expect(isIssuedTicket({ speakerId: "" })).toBe(false);
  });

  it("tell a guest-data request that a speaker ticket is the organisers' to remove", () => {
    const base = { status: "CONFIRMED" as const, checkedInAt: null, isCrew: false, endsAt: new Date(now.getTime() + DAY) };
    expect(guestRegistrationAction({ ...base, speakerTicket: true }, now)).toBe("speaker_ticket");
    expect(guestRegistrationAction({ ...base, speakerTicket: true, endsAt: new Date(now.getTime() - 1) }, now)).toBe("remove");
    expect(guestRegistrationAction(base, now)).toBe("cancel");
  });
});

describe("speaker slides", () => {
  it("are sent in parts that each stay under the Server Action limit", () => {
    expect(SLIDES_CHUNK_BYTES).toBeLessThan(6 * 1024 * 1024);
    expect(SLIDES_MAX_CHUNKS * SLIDES_CHUNK_BYTES).toBeGreaterThanOrEqual(SLIDES_MAX_BYTES);
    expect(slidesChunkCount(1)).toBe(1);
    expect(slidesChunkCount(SLIDES_CHUNK_BYTES)).toBe(1);
    expect(slidesChunkCount(SLIDES_CHUNK_BYTES + 1)).toBe(2);
    expect(slidesChunkCount(SLIDES_MAX_BYTES)).toBe(SLIDES_MAX_CHUNKS);
    for (const size of [0, -1, SLIDES_MAX_BYTES + 1, 1.5, Number.NaN]) expect(slidesChunkCount(size)).toBeNull();
  });

  it("are checked by their bytes, not their name", () => {
    expect(looksLikePdf(new TextEncoder().encode("%PDF-1.7\n..."))).toBe(true);
    expect(looksLikePdf(new TextEncoder().encode("<svg onload=alert(1)>"))).toBe(false);
    expect(looksLikePdf(new Uint8Array([0x25, 0x50, 0x44]))).toBe(false);
  });

  it("get a safe name ending in .pdf", () => {
    expect(safeSlidesFileName("My talk (final).pdf")).toBe("My talk (final).pdf");
    expect(safeSlidesFileName("../../etc/passwd")).toBe("etcpasswd.pdf");
    expect(safeSlidesFileName('evil"name<script>.PDF')).toBe("evilnamescript.pdf");
    expect(safeSlidesFileName("")).toBe("slides.pdf");
    expect(safeSlidesFileName(`${"a".repeat(400)}.pdf`).length).toBeLessThanOrEqual(120);
  });

  it("take only random upload ids and part numbers in range", () => {
    const uploadId = "3b241101-e2bb-4255-8caf-4136c566a962";
    expect(isSlidesUploadId(uploadId)).toBe(true);
    expect(isSlidesUploadId("../../other")).toBe(false);
    expect(slidesChunkSchema.safeParse({ sessionId: "s1", uploadId, index: "0" }).success).toBe(true);
    expect(slidesChunkSchema.safeParse({ sessionId: "s1", uploadId, index: String(SLIDES_MAX_CHUNKS) }).success).toBe(false);
    expect(finishSlidesSchema.safeParse({ sessionId: "s1", uploadId, parts: 0, fileName: "x.pdf" }).success).toBe(false);
    expect(finishSlidesSchema.safeParse({ sessionId: "s1", uploadId, parts: SLIDES_MAX_CHUNKS, fileName: "x.pdf" }).success).toBe(true);
  });
});

describe("speaker portal validators", () => {
  it("lower-case a private address and accept clearing it", () => {
    const parsed = setSpeakerEmailSchema.safeParse({ organisationSlug: "o", eventId: "e", speakerId: "s", email: " Ada@Example.TEST " });
    expect(parsed.success && parsed.data.email).toBe("ada@example.test");
    expect(setSpeakerEmailSchema.safeParse({ organisationSlug: "o", eventId: "e", speakerId: "s", email: "" }).success).toBe(true);
    expect(setSpeakerEmailSchema.safeParse({ organisationSlug: "o", eventId: "e", speakerId: "s", email: "not an address" }).success).toBe(false);
  });

  it("take http(s) links only and strip control characters from text", () => {
    const base = { name: "Ada\u0007 Lovelace", headline: "", organisation: "", bioHtml: "<p>Hi</p>", websiteUrl: "https://ada.example.test", linkedinUrl: "", xUrl: "" };
    const parsed = speakerProfileSubmissionSchema.safeParse(base);
    expect(parsed.success && parsed.data.name).toBe("Ada Lovelace");
    expect(speakerProfileSubmissionSchema.safeParse({ ...base, websiteUrl: "javascript:alert(1)" }).success).toBe(false);
    expect(speakerProfileSubmissionSchema.safeParse({ ...base, name: "  " }).success).toBe(false);
    expect(speakerProfileSubmissionSchema.safeParse({ ...base, extra: "x" }).success).toBe(false);
  });
});

describe("speaker portal plumbing", () => {
  it("shows Account → Speaking after Registrations only to speakers", () => {
    expect(accountTabsFor({ speaking: false })).toBe(ACCOUNT_TABS);
    const hrefs = accountTabsFor({ speaking: true }).map((tab) => tab.href);
    expect(hrefs.slice(0, 3)).toEqual(["/account", "/account/registrations", "/account/speaking"]);
    expect(accountTabsFor({ speaking: true }).filter((tab) => isAccountTabActive("/account/speaking/spk1", tab.href)).map((tab) => tab.href)).toEqual(["/account/speaking"]);
  });

  it("treats MANAGE_SPEAKERS as web-only and covered by events.manage", () => {
    expect(hasMobileOrganiserPermission([EventPermission.MANAGE_SPEAKERS])).toBe(false);
    expect(hasMobileOrganiserPermission([EventPermission.MANAGE_SPEAKERS, EventPermission.CHECK_IN])).toBe(true);
    expect(ORG_PERMISSIONS_COVERING_GRANT.MANAGE_SPEAKERS).toEqual(["events.manage"]);
  });

  it("lists both outbox kinds for a rolling update, as essential mail", () => {
    for (const kind of SPEAKER_PORTAL_OUTBOX_KINDS) {
      expect(isSpeakerPortalOutboxKind(kind)).toBe(true);
      expect(OUTBOX_KINDS_ADDED_AFTER_1_1).toContain(kind);
      expect(emailCategoryOf(kind)).toBe("essential");
    }
  });

  it("refuses malformed outbox payloads", () => {
    const token = "T".repeat(43);
    expect(asSpeakerPortalInvitePayload({ to: "a@example.test", speakerId: "spk1", token })).toEqual({ to: "a@example.test", speakerId: "spk1", token });
    expect(asSpeakerPortalInvitePayload({ to: "a@example.test", speakerId: "spk1", token: "short" })).toBeNull();
    expect(asSpeakerPortalInvitePayload({ to: "not-an-address", speakerId: "spk1", token })).toBeNull();
    expect(asSpeakerShareKitPayload({ to: "a@example.test", speakerId: "spk1" })).toEqual({ to: "a@example.test", speakerId: "spk1" });
    expect(asSpeakerShareKitPayload(["a@example.test"])).toBeNull();
  });

  it("emails a speaker's kit to their private address once they have one", () => {
    expect(shareKitEmailRecipient({ kind: "speaker", id: "spk1", email: null })).toBeNull();
    expect(shareKitEmailRecipient({ kind: "speaker", id: "spk1", email: "ada@example.test" })).toBe("ada@example.test");
  });

  it("escapes organiser and speaker text in the built-in emails and keeps the link private to the button", () => {
    const invite = buildSpeakerPortalInviteEmail({ to: "a@example.test", recipientName: "Ada <b>", eventTitle: "Robots & <Friends>", portalPath: `/speaker/${"T".repeat(43)}`, portalClosesOn: "13 April 2031" });
    expect(invite.html).not.toContain("<Friends>");
    expect(invite.html).toContain("Robots &amp; &lt;Friends&gt;");
    expect(invite.subject).toBe("Your speaker portal for Robots & <Friends>");
    expect(invite.portalUrl).toMatch(/\/speaker\/T{43}$/);
    const kit = buildSpeakerShareKitEmail({ to: "a@example.test", eventTitle: "Robot Day", kitLink: "https://events.example.test/o/e?utm_source=speaker", postText: "I'm speaking <b>", images: { square: "https://events.example.test/a", story: "https://events.example.test/b", landscape: "https://events.example.test/c" } });
    expect(kit.html).toContain("I&#39;m speaking &lt;b&gt;");
  });
});
