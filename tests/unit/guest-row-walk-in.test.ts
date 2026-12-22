import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { GuestRow, type GuestRowActions } from "@/components/event-dashboard/guests/GuestRow";

const actions = new Proxy({}, { get: () => vi.fn() }) as GuestRowActions;

function render(isWalkIn?: boolean) {
  return renderToStaticMarkup(
    createElement(GuestRow, {
      guest: {
        id: "r1",
        status: "CONFIRMED",
        createdAt: "2026-11-02T10:00:00.000Z",
        guestEmail: "family@example.test",
        guestName: "Sam Lee",
        user: null,
        checkedInAt: "2026-11-02T10:05:00.000Z",
        ticketUrl: "https://events.example.test/ticket/x",
        pass: { contactName: "Sam Lee", isContact: true, isMinor: false },
        isWalkIn,
      },
      timeZone: "UTC",
      now: "2026-11-02T12:00:00.000Z",
      busy: false,
      disabled: false,
      actions,
    }),
  );
}

describe("Guests · People walk-in chip", () => {
  it("marks a registration added at the door", () => {
    expect(render(true)).toContain(">Walk-in<");
  });

  it("shows nothing for online registrations and rows without the flag", () => {
    expect(render(false)).not.toContain(">Walk-in<");
    expect(render(undefined)).not.toContain(">Walk-in<");
  });
});
