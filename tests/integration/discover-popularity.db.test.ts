import { randomUUID } from "node:crypto";
import { isValidElement, type ReactNode } from "react";
import { EventPrivacyType, EventStatus, RsvpStatus } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/components/discover/DiscoverEventCard", () => ({ DiscoverEventCard: () => null }));

import { prisma } from "@/lib/db";
import { DiscoverEventCard } from "@/components/discover/DiscoverEventCard";
import DiscoverPage from "@/app/discover/page";

/*
 * Discover's "popular" sort (December 2026 audit, Y-102): an event whose
 * organiser hides the registration count ranks as if it had none, so its
 * position next to its neighbours does not reveal the hidden number.
 */

const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
const marker = `popularity${suffix}`;
let organisationId = "";

/** Card titles in the order the page renders them. */
function cardTitles(node: unknown, out: string[] = []): string[] {
  if (Array.isArray(node)) {
    for (const child of node) cardTitles(child, out);
  } else if (isValidElement(node)) {
    const props = node.props as Record<string, unknown> & { children?: ReactNode };
    if (node.type === DiscoverEventCard) out.push((props.event as { title: string }).title);
    for (const value of Object.values(props)) if (typeof value === "object" && value !== null) cardTitles(value, out);
  }
  return out;
}

async function eventWith(title: string, startsInDays: number, confirmed: number, showRegistrationCount: boolean) {
  const start = new Date(Date.now() + startsInDays * 86_400_000);
  const event = await prisma.event.create({
    data: {
      organisationId,
      title: `${marker} ${title}`,
      slug: `${title}-${suffix}`,
      startDateTime: start,
      endDateTime: new Date(start.getTime() + 3_600_000),
      timezone: "UTC",
      status: EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      showRegistrationCount,
      page: { create: { isPublished: true } },
    },
  });
  await prisma.rSVP.createMany({
    data: Array.from({ length: confirmed }, (_, i) => ({ eventId: event.id, guestEmail: `${title}${i}-${suffix}@example.test`, guestName: "Guest", attendeeKey: `guest:${title}${i}-${suffix}@example.test`, status: RsvpStatus.CONFIRMED })),
  });
}

describe("discover popular sort", () => {
  beforeAll(async () => {
    organisationId = (await prisma.organisation.create({ data: { name: `Popularity ${suffix}`, slug: `popularity-${suffix}` } })).id;
    // The hidden event has more confirmed guests and starts first.
    await eventWith("hidden", 30, 3, false);
    await eventWith("shown", 31, 1, true);
  });

  afterAll(async () => {
    if (organisationId) await prisma.organisation.delete({ where: { id: organisationId } });
    await prisma.$disconnect();
  });

  it("ranks an event that hides its count as if it had no registrations", async () => {
    const page = await DiscoverPage({ searchParams: Promise.resolve({ sort: "popular", q: marker }) });
    expect(cardTitles(page)).toEqual([`${marker} shown`, `${marker} hidden`]);
  });

  it("keeps date order unchanged", async () => {
    const page = await DiscoverPage({ searchParams: Promise.resolve({ q: marker }) });
    expect(cardTitles(page)).toEqual([`${marker} hidden`, `${marker} shown`]);
  });
});
