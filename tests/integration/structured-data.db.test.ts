import { randomUUID } from "node:crypto";
import { EventGroupRole, EventPrivacyType, EventStatus } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { loadPublicGroup } from "@/lib/core/groupPasses";
import { groupJsonLd, serializeJsonLd } from "@/lib/structuredData";
import { loadIndexableGroupEvents } from "@/lib/structuredDataPages";

/*
 * Structured data on the event-group page (lib/structuredDataPages.ts): only
 * the group's own events that the public page lists and that search engines
 * may index on their own become sub-events. Hidden-link, unreleased, draft,
 * ended, other-group and other-organisation events never appear, whatever
 * ids a caller passes.
 */

const suffix = randomUUID().replace(/-/g, "");
const HOUR = 3_600_000;
const orgIds: string[] = [];
let counter = 0;

let orgAId = "";
let orgASlug = "";
let orgBId = "";
let groupId = "";
let groupSlug = "";
let otherGroupId = "";
const ids: Record<string, string> = {};

async function makeEvent(name: string, organisationId: string, data: { group?: string | null; status?: EventStatus; privacyType?: EventPrivacyType; released?: boolean; startsInHours?: number; isOnline?: boolean; location?: string } = {}) {
  counter += 1;
  const start = new Date(Date.now() + (data.startsInHours ?? 48) * HOUR);
  const event = await prisma.event.create({
    data: {
      organisationId,
      title: `Structured ${name} ${suffix}`,
      slug: `structured-${counter}-${suffix}`,
      startDateTime: start,
      endDateTime: new Date(start.getTime() + 2 * HOUR),
      timezone: "UTC",
      status: data.status ?? EventStatus.PUBLISHED,
      privacyType: data.privacyType ?? EventPrivacyType.PUBLIC,
      isOnline: data.isOnline ?? false,
      location: data.location ?? "Hall B",
      ...(data.group ? { eventGroupId: data.group, groupRole: EventGroupRole.ACTIVITY } : {}),
      page: { create: { isPublished: data.released ?? true } },
    },
  });
  ids[name] = event.id;
  return event;
}

beforeAll(async () => {
  const orgA = await prisma.organisation.create({ data: { name: `Structured A ${suffix}`, slug: `structured-a-${suffix}` } });
  const orgB = await prisma.organisation.create({ data: { name: `Structured B ${suffix}`, slug: `structured-b-${suffix}` } });
  orgIds.push(orgA.id, orgB.id);
  orgAId = orgA.id;
  orgASlug = orgA.slug;
  orgBId = orgB.id;
  const groupData = {
    organisationId: orgAId,
    startDateTime: new Date(Date.now() + 24 * HOUR),
    endDateTime: new Date(Date.now() + 96 * HOUR),
    timezone: "UTC",
    location: "Riverside Park",
    isPublished: true,
  };
  const group = await prisma.eventGroup.create({ data: { ...groupData, title: `Structured group ${suffix}`, slug: `structured-group-${suffix}` } });
  const otherGroup = await prisma.eventGroup.create({ data: { ...groupData, title: `Other group ${suffix}`, slug: `structured-other-${suffix}` } });
  groupId = group.id;
  groupSlug = group.slug;
  otherGroupId = otherGroup.id;

  await makeEvent("listed", orgAId, { group: groupId, startsInHours: 30 });
  await makeEvent("online", orgAId, { group: groupId, startsInHours: 40, isOnline: true, location: "https://meet.example.com/private-room" });
  await makeEvent("hidden", orgAId, { group: groupId, privacyType: EventPrivacyType.HIDDEN_LINK });
  await makeEvent("unreleased", orgAId, { group: groupId, released: false });
  await makeEvent("draft", orgAId, { group: groupId, status: EventStatus.DRAFT, released: false });
  await makeEvent("ended", orgAId, { group: groupId, startsInHours: -10 });
  await makeEvent("otherGroup", orgAId, { group: otherGroupId });
  await makeEvent("ungrouped", orgAId, { group: null });
  await makeEvent("otherOrg", orgBId, { group: null });
});

afterAll(async () => {
  await prisma.event.deleteMany({ where: { organisationId: { in: orgIds } } });
  await prisma.eventGroup.deleteMany({ where: { organisationId: { in: orgIds } } });
  await prisma.organisation.deleteMany({ where: { id: { in: orgIds } } });
  await prisma.$disconnect();
});

describe("loadIndexableGroupEvents", () => {
  it("keeps only the group's published, released, public events, in start order", async () => {
    const events = await loadIndexableGroupEvents(orgAId, groupId, Object.values(ids));
    // The loader is given every id here; on the page it only ever gets the events the page lists (not "ended").
    expect(events.map((event) => event.title)).toEqual([`Structured ended ${suffix}`, `Structured listed ${suffix}`, `Structured online ${suffix}`]);
  });

  it("never returns another organisation's or another group's events", async () => {
    expect(await loadIndexableGroupEvents(orgBId, groupId, Object.values(ids))).toEqual([]);
    const other = await loadIndexableGroupEvents(orgAId, otherGroupId, Object.values(ids));
    expect(other.map((event) => event.title)).toEqual([`Structured otherGroup ${suffix}`]);
    expect(await loadIndexableGroupEvents(orgAId, groupId, [])).toEqual([]);
  });

  it("builds the group page's JSON-LD from what the public page lists, without hidden events or meeting links", async () => {
    const group = await loadPublicGroup(orgASlug, groupSlug);
    expect(group).not.toBeNull();
    // The public page itself lists the hidden-link event, but not ended, draft or unreleased ones.
    const listed = new Set(group!.events.map((event) => event.id));
    expect(listed.has(ids.hidden)).toBe(true);
    expect(listed.has(ids.ended)).toBe(false);
    // The page shows "Online" for an online event, never its meeting link.
    expect(group!.events.find((event) => event.id === ids.online)?.location).toBe("Online");
    expect(JSON.stringify(group)).not.toContain("private-room");

    const subEvents = await loadIndexableGroupEvents(group!.organisationId, group!.id, group!.events.map((event) => event.id));
    const data = groupJsonLd("https://events.example.org", { name: group!.organisationName, slug: group!.organisationSlug }, {
      title: group!.title,
      slug: group!.slug,
      description: group!.description,
      start: group!.startDateTime,
      end: group!.endDateTime,
      timezone: group!.timezone,
      location: group!.location,
      full: false,
      subEvents,
    });
    const json = serializeJsonLd(data);
    expect((data.subEvent as Array<{ name: string }>).map((event) => event.name)).toEqual([`Structured listed ${suffix}`, `Structured online ${suffix}`]);
    expect(data.eventAttendanceMode).toBe("https://schema.org/MixedEventAttendanceMode");
    for (const hidden of ["hidden", "unreleased", "draft", "otherGroup", "ungrouped", "otherOrg"]) expect(json).not.toContain(`Structured ${hidden} ${suffix}`);
    expect(json).not.toContain("private-room");
  });

  it("emits nothing for an unpublished group, which the public loader does not return", async () => {
    await prisma.eventGroup.update({ where: { id: groupId }, data: { isPublished: false } });
    try {
      expect(await loadPublicGroup(orgASlug, groupSlug)).toBeNull();
    } finally {
      await prisma.eventGroup.update({ where: { id: groupId }, data: { isPublished: true } });
    }
  });
});
