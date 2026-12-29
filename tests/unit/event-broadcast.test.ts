import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ prisma: {} }));

import { broadcastRecipientWhere, resolveBroadcastRecipients, rsvpMatchesBroadcastAudience, sanitizeBroadcastHtml, sanitizeBroadcastHtmlWithIssues } from "@/lib/eventBroadcast";

describe("broadcast audience selection", () => {
  it("builds a tenant-scoped predicate for each attendance filter", () => {
    expect(broadcastRecipientWhere("event_1", { statuses: ["CONFIRMED", "WAITLISTED"], attendance: "ANY" })).toEqual({
      eventId: "event_1",
      status: { in: ["CONFIRMED", "WAITLISTED"] },
    });
    expect(broadcastRecipientWhere("event_1", { statuses: ["CONFIRMED"], attendance: "CHECKED_IN" })).toEqual({
      eventId: "event_1",
      status: { in: ["CONFIRMED"] },
      checkedInAt: { not: null },
    });
    expect(broadcastRecipientWhere("event_1", { statuses: ["CONFIRMED"], attendance: "NOT_CHECKED_IN" })).toEqual({
      eventId: "event_1",
      status: { in: ["CONFIRMED"] },
      checkedInAt: null,
    });
  });

  it("re-evaluates membership of the audience at delivery time", () => {
    const audience = { statuses: ["CONFIRMED" as const], attendance: "NOT_CHECKED_IN" as const };
    expect(rsvpMatchesBroadcastAudience({ status: "CONFIRMED", checkedInAt: null }, audience)).toBe(true);
    expect(rsvpMatchesBroadcastAudience({ status: "CONFIRMED", checkedInAt: new Date() }, audience)).toBe(false);
    expect(rsvpMatchesBroadcastAudience({ status: "REJECTED", checkedInAt: null }, audience)).toBe(false);
    expect(rsvpMatchesBroadcastAudience({ status: "WAITLISTED", checkedInAt: null }, { statuses: ["WAITLISTED"], attendance: "ANY" })).toBe(true);
  });

  it("sends one email per address and prefers the account email over a guest email", async () => {
    const findMany = vi.fn().mockResolvedValue([
      { id: "rsvp_1", guestEmail: "Person@Example.test", user: null },
      { id: "rsvp_2", guestEmail: null, user: { email: "person@example.test" } },
      { id: "rsvp_3", guestEmail: "other@example.test", user: { email: "account@example.test" } },
      { id: "rsvp_4", guestEmail: null, user: { email: null } },
      { id: "rsvp_5", guestEmail: "   ", user: null },
    ]);
    const client = { rSVP: { findMany } } as unknown as Parameters<typeof resolveBroadcastRecipients>[0];

    const recipients = await resolveBroadcastRecipients(client, "event_1", { statuses: ["CONFIRMED"], attendance: "ANY" });

    expect(recipients).toEqual([
      { rsvpId: "rsvp_1", email: "person@example.test" },
      { rsvpId: "rsvp_3", email: "account@example.test" },
    ]);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { eventId: "event_1", status: { in: ["CONFIRMED"] } },
      select: { id: true, status: true, guestEmail: true, attendeeKey: true, user: { select: { email: true } }, pass: { select: { isChild: true } } },
    }));
  });

  it("skips anonymised registrations' placeholder addresses, so they are neither mailed nor counted", async () => {
    const findMany = vi.fn().mockResolvedValue([
      { id: "rsvp_1", status: "CONFIRMED", guestEmail: "removed+rsvp_1@anonymised.invalid", user: null },
      { id: "rsvp_2", status: "CONFIRMED", guestEmail: "Removed+rsvp_2@Anonymised.Invalid", user: null },
      { id: "rsvp_3", status: "CONFIRMED", guestEmail: "person@example.test", user: null },
    ]);
    const client = { rSVP: { findMany } } as unknown as Parameters<typeof resolveBroadcastRecipients>[0];

    await expect(resolveBroadcastRecipients(client, "event_1", { statuses: ["CONFIRMED"], attendance: "ANY" })).resolves.toEqual([
      { rsvpId: "rsvp_3", email: "person@example.test" },
    ]);
  });

  it("uses a person's confirmed registration so their email carries the ticket link", async () => {
    const findMany = vi.fn().mockResolvedValue([
      { id: "rsvp_waitlisted", status: "WAITLISTED", guestEmail: "person@example.test", user: null },
      { id: "rsvp_other", status: "WAITLISTED", guestEmail: "other@example.test", user: null },
      { id: "rsvp_confirmed", status: "CONFIRMED", guestEmail: null, user: { email: "Person@example.test" } },
      { id: "rsvp_later", status: "CONFIRMED", guestEmail: "person@example.test", user: null },
    ]);
    const client = { rSVP: { findMany } } as unknown as Parameters<typeof resolveBroadcastRecipients>[0];

    const recipients = await resolveBroadcastRecipients(client, "event_1", { statuses: ["CONFIRMED", "WAITLISTED"], attendance: "ANY" });

    expect(recipients).toEqual([
      { rsvpId: "rsvp_confirmed", email: "person@example.test" },
      { rsvpId: "rsvp_other", email: "other@example.test" },
    ]);
  });
});

describe("broadcast HTML sanitising", () => {
  it("keeps the supported subset, button classes, and link placeholders", () => {
    const html = '<h2>Hi</h2><p>Hello <strong>{{name}}</strong>, <em>welcome</em>.</p><ul><li>One</li></ul><blockquote><p>Quote</p></blockquote><p><a class="cta" href="{{ticketLink}}" target="_blank" rel="noopener">Ticket</a> <a href="{{scheduleUrl}}">Agenda</a> <a href="https://example.test/x" class="other">Site</a></p>';
    expect(sanitizeBroadcastHtml(html)).toBe('<h2>Hi</h2><p>Hello <strong>{{name}}</strong>, <em>welcome</em>.</p><ul><li>One</li></ul><blockquote><p>Quote</p></blockquote><p><a class="cta" href="{{ticketLink}}">Ticket</a> <a href="{{scheduleUrl}}">Agenda</a> <a href="https://example.test/x">Site</a></p>');
  });

  it("strips scripts, event handlers, styles, images, and unsafe link schemes", () => {
    const html = '<p onclick="x()" style="color:red">Hi<script>alert(1)</script><img src="x" onerror="alert(1)"></p><p><a href="javascript:alert(1)">bad</a><a href="{{nope}}">unknown</a></p><iframe src="https://evil.test"></iframe>';
    const clean = sanitizeBroadcastHtml(html);
    expect(clean).toBe("<p>Hi</p><p><a>bad</a><a>unknown</a></p>");
  });

  it("takes a private link out of a longer link destination and reports it", () => {
    const html = '<p><a href="https://elsewhere.example/?t={{ticketLink}}">Claim</a> <a href="mailto:x@elsewhere.example?body={{ feedbackUrl }}">Mail</a> <a href="https://share.example/?u={{eventUrl}}">Share</a> <a class="cta" href="{{ticketLink}}">Ticket</a></p>';
    expect(sanitizeBroadcastHtmlWithIssues(html)).toEqual({
      html: '<p><a href="https://elsewhere.example/?t=">Claim</a> <a href="mailto:x@elsewhere.example?body=">Mail</a> <a href="https://share.example/?u={{eventUrl}}">Share</a> <a class="cta" href="{{ticketLink}}">Ticket</a></p>',
      misplacedPrivateLinks: ["ticketLink", "feedbackUrl"],
    });
    expect(sanitizeBroadcastHtmlWithIssues('<p><a href="{{ticketLink}}">Ticket</a> {{ticketLink}}</p>').misplacedPrivateLinks).toEqual([]);
  });

  it("reports a private link typed right after a web address, or as the text of a link to a typed address", () => {
    for (const html of [
      "<p>Visit https://other.example/?t={{ticketLink}} now</p>",
      "<p>Visit https://other.example/?t=<strong>{{ticketLink}}</strong></p>",
      "<p>mailto:x@other.example?body={{feedbackUrl}}</p>",
      '<p><a href="https://other.example/">https://other.example/?t={{ticketLink}}</a></p>',
      '<p><a href="https://other.example/">{{ticketLink}}</a></p>',
      '<p><a href="https://other.example/">Go</a>{{ticketLink}}</p>',
    ]) {
      const result = sanitizeBroadcastHtmlWithIssues(html);
      expect(result.misplacedPrivateLinks.length, html).toBe(1);
      expect(result.html, html).not.toMatch(/ticketLink|feedbackUrl/);
    }
    // Whitespace or a new paragraph ends the address; visible text on its own is fine.
    for (const html of [
      "<p>Visit https://other.example/ and {{ticketLink}}</p>",
      "<p>https://other.example/</p><p>{{ticketLink}}</p>",
      "<p>Your ticket: {{ticketLink}}</p>",
      '<p><a href="{{eventUrl}}">Event</a> {{ticketLink}}</p>',
    ]) expect(sanitizeBroadcastHtmlWithIssues(html).misplacedPrivateLinks, html).toEqual([]);
  });

  it("keeps a misplaced private link as typed when asked, still reporting it (drafts)", () => {
    const html = "<p>Visit https://other.example/?t={{ticketLink}}</p>";
    expect(sanitizeBroadcastHtmlWithIssues(html, { keepMisplaced: true })).toEqual({ html, misplacedPrivateLinks: ["ticketLink"] });
  });

  it("keeps links whose scheme is written in capitals", () => {
    expect(sanitizeBroadcastHtml('<p><a href="HTTPS://Example.test/x">Site</a> <a href="MailTo:hi@example.test">Mail</a> <a href="{{TicketLink}}">Bad</a></p>'))
      .toBe('<p><a href="HTTPS://Example.test/x">Site</a> <a href="MailTo:hi@example.test">Mail</a> <a>Bad</a></p>');
  });
});
