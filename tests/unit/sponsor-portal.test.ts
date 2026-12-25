import { describe, expect, it } from "vitest";
import {
  SPONSOR_FILE_MAX_BYTES,
  SPONSOR_FILE_NAME_MAX,
  SPONSOR_PORTAL_DAYS_AFTER_EVENT,
  addSponsorContactSchema,
  deliverableAppliesTo,
  deliverableOverdue,
  deliverableState,
  detectSponsorFileKind,
  dueOnKey,
  formatDueOn,
  formatFileSize,
  isSponsorPortalTokenShape,
  parseDueOn,
  reviewSponsorDeliverableSchema,
  safeSponsorFileName,
  saveSponsorDeliverableSchema,
  sponsorContactStatus,
  sponsorDeliverableSubmissionSchema,
  sponsorPortalClosesAt,
  sponsorPortalOpen,
  sponsorPortalPath,
  sponsorProfileSubmissionSchema,
  todayKeyIn,
} from "@/lib/sponsorPortal";
import { generateSponsorPortalToken, hashSponsorPortalToken } from "@/lib/sponsorPortalToken";
import { asSponsorPortalInvitePayload, asSponsorShareKitPayload, isSponsorPortalOutboxKind, SPONSOR_PORTAL_OUTBOX_KINDS } from "@/lib/sponsorPortalOutbox";
import { OUTBOX_KINDS_ADDED_AFTER_1_0, OUTBOX_KINDS_ADDED_AFTER_1_1, BULK_OUTBOX_KINDS, ACCOUNT_OUTBOX_KINDS } from "@/lib/outbox";
import { emailCategoryOf } from "@/lib/email/categories";
import { EMAIL_TEMPLATE_KIND_IDS, emailTemplateKind } from "@/lib/emailTemplates/catalog";
import { hasMobileOrganiserPermission } from "@/lib/mobile/permissions";

const bytes = (...values: number[]) => new Uint8Array(values);
const text = (value: string) => new TextEncoder().encode(value);
const target = { organisationSlug: "example-makers", eventId: "evt_1" };

describe("sponsor portal link tokens", () => {
  it("are 256 random bits in base64url, stored only as a SHA-256 digest", () => {
    const first = generateSponsorPortalToken();
    const second = generateSponsorPortalToken();
    expect(first.raw).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(first.raw).not.toBe(second.raw);
    expect(first.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(first.hash).toBe(hashSponsorPortalToken(first.raw));
    expect(first.hash).not.toContain(first.raw);
  });

  it("checks the shape before any lookup", () => {
    expect(isSponsorPortalTokenShape("A".repeat(43))).toBe(true);
    for (const value of ["A".repeat(42), "A".repeat(44), `${"A".repeat(42)}=`, `${"A".repeat(42)}/`, "", null, 42, undefined]) {
      expect(isSponsorPortalTokenShape(value)).toBe(false);
    }
  });

  it("builds the portal path with the token encoded", () => {
    expect(sponsorPortalPath("abc_DEF-123")).toBe("/sponsor/abc_DEF-123");
  });

  it("stays open until the fixed number of days after the event ends", () => {
    const end = new Date("2030-03-14T21:00:00.000Z");
    const closes = sponsorPortalClosesAt(end);
    expect(closes.getTime() - end.getTime()).toBe(SPONSOR_PORTAL_DAYS_AFTER_EVENT * 86_400_000);
    expect(sponsorPortalOpen(end, new Date("2030-01-01T00:00:00.000Z"))).toBe(true);
    expect(sponsorPortalOpen(end, closes)).toBe(true);
    expect(sponsorPortalOpen(end, new Date(closes.getTime() + 1))).toBe(false);
  });

  it("describes each contact for the organiser without ever exposing the link", () => {
    expect(sponsorContactStatus({ hasLink: false, invitedAt: null, lastOpenedAt: null })).toBe("not_invited");
    expect(sponsorContactStatus({ hasLink: true, invitedAt: new Date(), lastOpenedAt: null })).toBe("invited");
    expect(sponsorContactStatus({ hasLink: true, invitedAt: new Date(), lastOpenedAt: new Date() })).toBe("opened");
    expect(sponsorContactStatus({ hasLink: false, invitedAt: new Date(), lastOpenedAt: new Date() })).toBe("access_off");
  });
});

describe("deliverables", () => {
  it("apply to every sponsor without tiers, otherwise only to the chosen tiers", () => {
    expect(deliverableAppliesTo({ tiers: [] }, "GOLD")).toBe(true);
    expect(deliverableAppliesTo({ tiers: ["GOLD", "PLATINUM"] }, "GOLD")).toBe(true);
    expect(deliverableAppliesTo({ tiers: ["GOLD"] }, "PARTNER")).toBe(false);
  });

  it("map submissions to states", () => {
    expect(deliverableState(null)).toBe("not_started");
    expect(deliverableState({ status: "SUBMITTED" })).toBe("submitted");
    expect(deliverableState({ status: "CHANGES_REQUESTED" })).toBe("changes_requested");
    expect(deliverableState({ status: "ACCEPTED" })).toBe("accepted");
  });

  it("store due dates as calendar days and compare them in the event's time zone", () => {
    expect(parseDueOn("2027-01-10")?.toISOString()).toBe("2027-01-10T00:00:00.000Z");
    expect(parseDueOn("2027-02-30")).toBeNull();
    expect(parseDueOn("10/01/2027")).toBeNull();
    expect(parseDueOn("")).toBeNull();
    expect(dueOnKey(new Date("2027-01-10T00:00:00.000Z"))).toBe("2027-01-10");
    expect(dueOnKey(null)).toBeNull();
    expect(formatDueOn("2027-01-10")).toBe("10 January 2027");
    // 23:30 UTC on 9 January is already 10 January in Kolkata.
    const now = new Date("2027-01-09T23:30:00.000Z");
    expect(todayKeyIn("Asia/Kolkata", now)).toBe("2027-01-10");
    expect(todayKeyIn("America/New_York", now)).toBe("2027-01-09");
    expect(todayKeyIn("Not/AZone", now)).toBe("2027-01-09");
  });

  it("are overdue only after the due day and while not done", () => {
    expect(deliverableOverdue("2027-01-10", "not_started", "2027-01-10")).toBe(false);
    expect(deliverableOverdue("2027-01-10", "not_started", "2027-01-11")).toBe(true);
    expect(deliverableOverdue("2027-01-10", "submitted", "2027-01-11")).toBe(true);
    expect(deliverableOverdue("2027-01-10", "accepted", "2027-01-11")).toBe(false);
    expect(deliverableOverdue(null, "not_started", "2099-01-01")).toBe(false);
  });
});

describe("deliverable files", () => {
  it("are recognised by their bytes, not their name or browser type", () => {
    expect(detectSponsorFileKind(text("%PDF-1.7\n..."))).toBe("pdf");
    expect(detectSponsorFileKind(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0))).toBe("png");
    expect(detectSponsorFileKind(bytes(0xff, 0xd8, 0xff, 0xe0))).toBe("jpeg");
    expect(detectSponsorFileKind(text("RIFF\u0000\u0000\u0000\u0000WEBPVP8 "))).toBe("webp");
    expect(detectSponsorFileKind(text("GIF89a"))).toBe("gif");
    expect(detectSponsorFileKind(text("%!PS-Adobe-3.0 EPSF-3.0"))).toBe("postscript");
    expect(detectSponsorFileKind(bytes(0xc5, 0xd0, 0xd3, 0xc6, 0))).toBe("postscript");
    expect(detectSponsorFileKind(bytes(0x50, 0x4b, 0x03, 0x04, 0))).toBe("zip");
    expect(detectSponsorFileKind(text('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"></svg>'))).toBe("svg");
    expect(detectSponsorFileKind(text('﻿  <svg viewBox="0 0 1 1"></svg>'))).toBe("svg");
  });

  it("refuses anything else, including HTML and scripts named like an image", () => {
    for (const value of ["<html><script>alert(1)</script></html>", "<!DOCTYPE html><svg></svg>", "#!/bin/sh\necho", "MZ\u0090\u0000", "plain text", "<?xml version='1.0'?><note/>"]) {
      expect(detectSponsorFileKind(text(value)), value).toBeNull();
    }
    expect(detectSponsorFileKind(new Uint8Array())).toBeNull();
  });

  it("get a safe name that ends in an extension matching what they are", () => {
    expect(safeSponsorFileName("Banner logo (final).pdf", "pdf")).toBe("Banner logo (final).pdf");
    expect(safeSponsorFileName("logo.ai", "pdf")).toBe("logo.ai");
    expect(safeSponsorFileName("evil.html", "png")).toBe("evil.png");
    expect(safeSponsorFileName("../../etc/passwd", "zip")).toBe("etcpasswd.zip");
    expect(safeSponsorFileName('quo"te\r\n<b>.svg', "svg")).toBe("quoteb.svg");
    expect(safeSponsorFileName("...", "pdf")).toBe("file.pdf");
    expect(safeSponsorFileName("Café logo.png", "png")).toBe("Cafe logo.png");
    expect(safeSponsorFileName(`${"x".repeat(300)}.pdf`, "pdf")).toHaveLength(SPONSOR_FILE_NAME_MAX);
  });

  it("are limited to 5 MB and shown with a readable size", () => {
    expect(SPONSOR_FILE_MAX_BYTES).toBe(5 * 1024 * 1024);
    expect(formatFileSize(1536 * 1024)).toBe("1.5 MB");
    expect(formatFileSize(340 * 1024)).toBe("340 KB");
    expect(formatFileSize(10)).toBe("1 KB");
  });
});

describe("validators", () => {
  it("normalise contacts and refuse unknown keys", () => {
    expect(addSponsorContactSchema.parse({ ...target, sponsorId: "spn_1", name: "  Ada  ", email: " ADA@Example.Test " })).toMatchObject({ name: "Ada", email: "ada@example.test" });
    expect(addSponsorContactSchema.safeParse({ ...target, sponsorId: "spn_1", name: "", email: "ada@example.test" }).success).toBe(false);
    expect(addSponsorContactSchema.safeParse({ ...target, sponsorId: "spn_1", name: "Ada", email: "not-an-email" }).success).toBe(false);
    expect(addSponsorContactSchema.safeParse({ ...target, sponsorId: "spn_1", name: "Ada", email: "ada@example.test", token: "x" }).success).toBe(false);
    expect(addSponsorContactSchema.safeParse({ ...target, sponsorId: "spn_1", name: "A\u0000da", email: "ada@example.test" }).success).toBe(false);
  });

  it("check deliverables: name, real dates, known tiers once each", () => {
    expect(saveSponsorDeliverableSchema.parse({ ...target, title: " Banner logo ", dueOn: "2027-01-10", tiers: ["GOLD"] })).toMatchObject({ title: "Banner logo", dueOn: "2027-01-10", requiresFile: false, tiers: ["GOLD"] });
    expect(saveSponsorDeliverableSchema.safeParse({ ...target, title: "Banner", dueOn: "2027-13-01" }).success).toBe(false);
    expect(saveSponsorDeliverableSchema.safeParse({ ...target, title: "Banner", tiers: ["DIAMOND"] }).success).toBe(false);
    expect(saveSponsorDeliverableSchema.safeParse({ ...target, title: "Banner", tiers: ["GOLD", "GOLD"] }).success).toBe(false);
    expect(saveSponsorDeliverableSchema.safeParse({ ...target, title: "   " }).success).toBe(false);
  });

  it("strip control characters from notes and cap their length", () => {
    expect(reviewSponsorDeliverableSchema.parse({ ...target, deliverableId: "d", sponsorId: "s", decision: "accept", note: "Thanks\u0007 a lot\n", seenSubmittedAt: null })).toMatchObject({ note: "Thanks a lot" });
    // Marking done and asking for changes name the submission the organiser saw.
    expect(reviewSponsorDeliverableSchema.safeParse({ ...target, deliverableId: "d", sponsorId: "s", decision: "accept" }).success).toBe(false);
    expect(reviewSponsorDeliverableSchema.safeParse({ ...target, deliverableId: "d", sponsorId: "s", decision: "request_changes", seenSubmittedAt: "yesterday" }).success).toBe(false);
    expect(reviewSponsorDeliverableSchema.safeParse({ ...target, deliverableId: "d", sponsorId: "s", decision: "request_changes", seenSubmittedAt: "2031-01-10T09:30:00.000Z" }).success).toBe(true);
    expect(reviewSponsorDeliverableSchema.safeParse({ ...target, deliverableId: "d", sponsorId: "s", decision: "reopen" }).success).toBe(true);
    expect(reviewSponsorDeliverableSchema.safeParse({ ...target, deliverableId: "d", sponsorId: "s", decision: "approve" }).success).toBe(false);
    expect(sponsorDeliverableSubmissionSchema.safeParse({ deliverableId: "d", note: "x".repeat(1001) }).success).toBe(false);
  });

  it("accept only http(s) websites in a profile change", () => {
    expect(sponsorProfileSubmissionSchema.parse({ description: " Robots ", websiteUrl: "https://example.test" })).toEqual({ description: "Robots", websiteUrl: "https://example.test" });
    expect(sponsorProfileSubmissionSchema.parse({ description: "", websiteUrl: "" })).toEqual({ description: "", websiteUrl: "" });
    for (const websiteUrl of ["javascript:alert(1)", "ftp://example.test", "example.test", "data:text/html,x"]) {
      expect(sponsorProfileSubmissionSchema.safeParse({ description: "", websiteUrl }).success, websiteUrl).toBe(false);
    }
    expect(sponsorProfileSubmissionSchema.safeParse({ description: "x".repeat(4001), websiteUrl: "" }).success).toBe(false);
  });
});

describe("sponsor portal emails", () => {
  it("are new kinds the previous release requeues once, sent one at a time rather than in bulk", () => {
    for (const kind of SPONSOR_PORTAL_OUTBOX_KINDS) {
      expect(isSponsorPortalOutboxKind(kind)).toBe(true);
      expect(OUTBOX_KINDS_ADDED_AFTER_1_1).toContain(kind);
      expect(OUTBOX_KINDS_ADDED_AFTER_1_0).not.toContain(kind);
      expect(emailCategoryOf(kind)).toBe("essential");
      expect(BULK_OUTBOX_KINDS).not.toContain(kind);
      expect(ACCOUNT_OUTBOX_KINDS).not.toContain(kind);
      expect(EMAIL_TEMPLATE_KIND_IDS).toContain(kind);
    }
    expect(emailTemplateKind("sponsor-portal-invite").required).toEqual(["portalUrl"]);
    expect(emailTemplateKind("sponsor-portal-invite").variables.find((variable) => variable.name === "portalUrl")?.type).toBe("secretUrl");
    expect(emailTemplateKind("sponsor-share-kit").variables.every((variable) => variable.type !== "secretUrl")).toBe(true);
  });

  it("parse only well-formed payloads", () => {
    const token = "B".repeat(43);
    expect(asSponsorPortalInvitePayload({ to: "ada@example.test", contactId: "c1", token })).toEqual({ to: "ada@example.test", contactId: "c1", token });
    expect(asSponsorPortalInvitePayload({ to: "ada@example.test", contactId: "c1", token: "short" })).toBeNull();
    expect(asSponsorPortalInvitePayload({ to: "nope", contactId: "c1", token })).toBeNull();
    expect(asSponsorPortalInvitePayload(["x"])).toBeNull();
    expect(asSponsorShareKitPayload({ to: "ada@example.test", contactId: "c1", sponsorId: "s1" })).toEqual({ to: "ada@example.test", contactId: "c1", sponsorId: "s1" });
    expect(asSponsorShareKitPayload({ to: "ada@example.test", contactId: "", sponsorId: "s1" })).toBeNull();
  });
});

describe("the mobile API", () => {
  it("treats MANAGE_SPONSORS as web-only, like JUDGE", () => {
    expect(hasMobileOrganiserPermission(["MANAGE_SPONSORS"])).toBe(false);
    expect(hasMobileOrganiserPermission(["JUDGE", "MANAGE_SPONSORS"])).toBe(false);
    expect(hasMobileOrganiserPermission(["MANAGE_SPONSORS", "CHECK_IN"])).toBe(true);
  });
});
