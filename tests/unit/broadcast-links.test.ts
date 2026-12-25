import { describe, expect, it } from "vitest";
import { broadcastCampaign, broadcastUtmQuery, withBroadcastUtm } from "@/lib/broadcastLinks";
import { entrySource, normalizeTrafficValue } from "@/lib/pageAnalytics/normalize";
import { deliveryLine, isTracked, sumReach, unfinished, visitsLine, type BroadcastReach } from "@/components/event-dashboard/emails/reach";

const id = "cmj4k2x9p0001ab12cd34ef56";

describe("broadcast campaign tags", () => {
  it("derives a campaign that page visits store unchanged", () => {
    const campaign = broadcastCampaign(id);
    expect(campaign).toBe(`b-${id}`);
    expect(normalizeTrafficValue(campaign)).toBe(campaign);
    expect(broadcastCampaign("ABC_Def")).toBe("b-abc_def");
  });

  it("is read back by the visit counter as source yuyu, medium email and the campaign", () => {
    const params = new URLSearchParams(broadcastUtmQuery(id));
    expect(entrySource({ s: params.get("utm_source")!, m: params.get("utm_medium")!, c: params.get("utm_campaign")! }, "events.example.test")).toEqual({
      source: "yuyu",
      medium: "email",
      campaign: `b-${id}`,
    });
  });

  it("tags the event page and the programme", () => {
    expect(withBroadcastUtm("https://events.example.test/org/mixer", id)).toBe(`https://events.example.test/org/mixer?utm_source=yuyu&utm_medium=email&utm_campaign=b-${id}`);
    expect(withBroadcastUtm("https://events.example.test/org/mixer/schedule", id)).toBe(`https://events.example.test/org/mixer/schedule?utm_source=yuyu&utm_medium=email&utm_campaign=b-${id}`);
  });

  it.each([
    "https://events.example.test/ticket/secret-token",
    "https://events.example.test/pass/view-token",
    "https://events.example.test/pass/manage/manage-token",
    "https://events.example.test/org/mixer/feedback",
    "https://events.example.test/org/mixer/feedback?t=secret-token",
    "https://events.example.test/certificates/secret",
    "https://events.example.test/certificate/secret",
    "https://events.example.test/attendance/secret",
    "https://events.example.test/manage/secret",
    "https://events.example.test/invite/secret",
    "https://events.example.test/join/secret",
    "https://events.example.test/reset-password?token=secret",
    "https://events.example.test/verify-email?token=secret",
    "https://events.example.test/submission/secret",
    "https://events.example.test/api/ticket/secret/status",
    "https://events.example.test/org/mixer#programme",
  ])("never tags a capability or already-parameterised link: %s", (url) => {
    expect(withBroadcastUtm(url, id)).toBe(url);
  });

  it("leaves anything that is not an absolute URL alone, and does nothing without a broadcast", () => {
    expect(withBroadcastUtm("/org/mixer", id)).toBe("/org/mixer");
    expect(withBroadcastUtm("not a url", id)).toBe("not a url");
    expect(withBroadcastUtm("https://events.example.test/org/mixer", "")).toBe("https://events.example.test/org/mixer");
  });
});

function reach(overrides: Partial<BroadcastReach> = {}): BroadcastReach {
  return { campaign: "b-x", tracked: true, recipients: 10, delivered: 8, failed: 1, skipped: 1, bounced: 0, waiting: 0, visits: 4, registrations: 2, ...overrides };
}

describe("broadcast reach wording", () => {
  it("tells tracked rows from rows sent before counting began", () => {
    expect(isTracked({ recipientCount: 3, deliveredCount: 0, failedCount: 0, skippedCount: 0 })).toBe(true);
    expect(isTracked({ recipientCount: 3, deliveredCount: null, failedCount: null, skippedCount: null })).toBe(false);
  });

  it("reports what is not yet finished, never below zero", () => {
    expect(unfinished({ recipientCount: 10, deliveredCount: 6, failedCount: 1, skippedCount: 1 })).toBe(2);
    expect(unfinished({ recipientCount: 2, deliveredCount: 3, failedCount: 0, skippedCount: 0 })).toBe(0);
    expect(unfinished({ recipientCount: 10, deliveredCount: null, failedCount: null, skippedCount: null })).toBe(0);
  });

  it("always shows delivered and only the other counts that are not zero", () => {
    expect(deliveryLine(reach())).toBe("8 delivered · 1 failed · 1 skipped");
    expect(deliveryLine(reach({ delivered: 0, failed: 0, skipped: 0, waiting: 1200 }))).toBe("0 delivered · 1,200 sending");
  });

  it("words visits and sign-ups from the email", () => {
    expect(visitsLine(reach())).toBe("4 visits and 2 sign-ups from this email's links");
    expect(visitsLine(reach({ visits: 1, registrations: 1 }))).toBe("1 visit and 1 sign-up from this email's links");
    expect(visitsLine(reach({ visits: 0, registrations: 0 }))).toBe("No visits from this email's links yet");
  });

  it("adds delivery up over tracked emails only, and visits over all", () => {
    const totals = sumReach([reach(), reach({ tracked: false, recipients: 50, delivered: 0, failed: 0, skipped: 0, visits: 1, registrations: 0 })]);
    expect(totals).toEqual({ emails: 2, tracked: 1, recipients: 60, trackedRecipients: 10, delivered: 8, failed: 1, skipped: 1, bounced: 0, visits: 5, registrations: 2 });
  });
});
