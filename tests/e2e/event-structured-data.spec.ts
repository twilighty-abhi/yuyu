import { randomUUID } from "node:crypto";
import { ContentVisibility, EventGroupRole, EventPrivacyType, EventStatus, PrismaClient } from "@prisma/client";
import { expect, test, type APIResponse } from "@playwright/test";

/*
 * Structured data for search engines (lib/structuredData.ts): JSON-LD on
 * indexable public pages only, carrying the request's CSP nonce, and nothing
 * on hidden-link, unlisted, invite-only, draft or unreleased pages.
 */

test.describe.configure({ mode: "serial" });
const prisma = new PrismaClient();
const suffix = randomUUID().replaceAll("-", "");
const orgSlug = `structured-${suffix}`;
const start = new Date("2035-05-10T09:00:00.000Z");
const end = new Date("2035-05-10T17:00:00.000Z");
let organisationId = "";
let publicInstanceId = "";
let hiddenInstanceId = "";

const LD_SCRIPT = /<script\b([^>]*)type="application\/ld\+json"([^>]*)>([\s\S]*?)<\/script>/g;

/** Every JSON-LD block in the page's HTML, with the nonce each one carries. */
async function jsonLdBlocks(response: APIResponse) {
  const html = await response.text();
  return [...html.matchAll(LD_SCRIPT)].map((match) => {
    const attributes = `${match[1]} ${match[2]}`;
    return { nonce: /nonce="([^"]*)"/.exec(attributes)?.[1] ?? null, data: JSON.parse(match[3]!) as Record<string, unknown>, raw: match[3]! };
  });
}

function cspNonce(response: APIResponse) {
  return /'nonce-([^']+)'/.exec(response.headers()["content-security-policy"] ?? "")?.[1] ?? null;
}

async function makeEvent(slug: string, data: { privacyType?: EventPrivacyType; listedPublicly?: boolean; status?: EventStatus; released?: boolean; isOnline?: boolean; location?: string; eventGroupId?: string }) {
  return prisma.event.create({
    data: {
      organisationId,
      title: `Structured ${slug} ${suffix}`,
      slug,
      description: `About ${slug} </script><b>bold</b>`,
      startDateTime: start,
      endDateTime: end,
      timezone: "Asia/Kolkata",
      status: data.status ?? EventStatus.PUBLISHED,
      privacyType: data.privacyType ?? EventPrivacyType.PUBLIC,
      listedPublicly: data.listedPublicly ?? false,
      isOnline: data.isOnline ?? false,
      location: data.location ?? "Community Hall",
      ...(data.eventGroupId ? { eventGroupId: data.eventGroupId, groupRole: EventGroupRole.ACTIVITY } : {}),
      page: { create: { isPublished: data.released ?? (data.status ?? EventStatus.PUBLISHED) === EventStatus.PUBLISHED } },
    },
  });
}

test.beforeAll(async () => {
  const organisation = await prisma.organisation.create({ data: { name: `Structured Org ${suffix}`, slug: orgSlug, description: "Monthly community meetups." } });
  organisationId = organisation.id;

  const listed = await makeEvent("listed-event", {});
  const track = await prisma.eventScheduleTrack.create({ data: { eventId: listed.id, name: "Main hall", sortOrder: 0 } });
  const speaker = await prisma.eventSpeaker.create({ data: { eventId: listed.id, name: "Ada Example", slug: "ada", visibility: ContentVisibility.PUBLISHED } });
  await prisma.eventSpeaker.create({ data: { eventId: listed.id, name: "Draft Speaker", slug: "draft-speaker", visibility: ContentVisibility.DRAFT } });
  const session = await prisma.eventSession.create({
    data: { eventId: listed.id, trackId: track.id, title: "Opening talk", slug: "opening", descriptionHtml: "<p>Welcome &amp; intro</p>", startDateTime: start, endDateTime: new Date(start.getTime() + 3_600_000), visibility: ContentVisibility.PUBLISHED },
  });
  await prisma.eventSessionSpeaker.create({ data: { eventSessionId: session.id, speakerId: speaker.id } });

  await makeEvent("online-event", { isOnline: true, location: "https://meet.example.com/private-room" });
  await makeEvent("approval-listed", { privacyType: EventPrivacyType.APPROVAL_REQUIRED, listedPublicly: true });
  const hidden = await makeEvent("hidden-link", { privacyType: EventPrivacyType.HIDDEN_LINK });
  const hiddenTrack = await prisma.eventScheduleTrack.create({ data: { eventId: hidden.id, name: "Main hall", sortOrder: 0 } });
  await prisma.eventSession.create({ data: { eventId: hidden.id, trackId: hiddenTrack.id, title: "Hidden talk", slug: "hidden-talk", startDateTime: start, endDateTime: end, visibility: ContentVisibility.PUBLISHED } });
  await makeEvent("approval-unlisted", { privacyType: EventPrivacyType.APPROVAL_REQUIRED });

  const group = await prisma.eventGroup.create({
    data: { organisationId, title: `Structured group ${suffix}`, slug: "festival", startDateTime: start, endDateTime: end, timezone: "UTC", location: "Riverside Park", isPublished: true },
  });
  await makeEvent("group-public", { eventGroupId: group.id });
  await makeEvent("group-hidden", { eventGroupId: group.id, privacyType: EventPrivacyType.HIDDEN_LINK });

  const seriesBase = { organisationId, recurrenceRule: "DTSTART:20350510T090000Z\nRRULE:FREQ=WEEKLY;COUNT=1", instanceDurationMs: 3_600_000, timezone: "UTC", status: EventStatus.PUBLISHED };
  const publicSeries = await prisma.eventSeries.create({
    data: { ...seriesBase, title: `Structured weekly ${suffix}`, slug: "weekly", privacyType: EventPrivacyType.PUBLIC, instances: { create: [{ startDateTime: start, endDateTime: new Date(start.getTime() + 3_600_000) }] } },
    include: { instances: true },
  });
  publicInstanceId = publicSeries.instances[0]!.id;
  const hiddenSeries = await prisma.eventSeries.create({
    data: { ...seriesBase, title: `Structured hidden weekly ${suffix}`, slug: "hidden-weekly", privacyType: EventPrivacyType.HIDDEN_LINK, instances: { create: [{ startDateTime: start, endDateTime: new Date(start.getTime() + 3_600_000) }] } },
    include: { instances: true },
  });
  hiddenInstanceId = hiddenSeries.instances[0]!.id;
});

test.afterAll(async () => {
  if (organisationId) {
    await prisma.event.deleteMany({ where: { organisationId } });
    await prisma.eventGroup.deleteMany({ where: { organisationId } });
    await prisma.organisation.delete({ where: { id: organisationId } });
  }
  await prisma.$disconnect();
});

test("a listed event page carries one escaped Event block with the request's CSP nonce", async ({ request }) => {
  const response = await request.get(`/${orgSlug}/listed-event`);
  expect(response.status()).toBe(200);
  const blocks = await jsonLdBlocks(response);
  expect(blocks).toHaveLength(1);
  const [block] = blocks;
  expect(block!.nonce).toBeTruthy();
  expect(block!.nonce).toBe(cspNonce(response));
  // The organiser's "</script>" stays inside the data block.
  expect(block!.raw).not.toContain("</script>");
  expect(block!.data).toMatchObject({
    "@context": "https://schema.org",
    "@type": "Event",
    name: `Structured listed-event ${suffix}`,
    startDate: "2035-05-10T14:30:00+05:30",
    endDate: "2035-05-10T22:30:00+05:30",
    eventStatus: "https://schema.org/EventScheduled",
    eventAttendanceMode: "https://schema.org/OfflineEventAttendanceMode",
    location: { "@type": "Place", name: "Community Hall" },
    description: "About listed-event </script><b>bold</b>",
    organizer: { "@type": "Organization", name: `Structured Org ${suffix}` },
    isAccessibleForFree: true,
    offers: { "@type": "Offer", price: 0, availability: "https://schema.org/InStock" },
  });
  expect(String(block!.data.url)).toMatch(new RegExp(`/${orgSlug}/listed-event$`));
  expect((block!.data.performer as Array<{ name: string }>).map((person) => person.name)).toEqual(["Ada Example"]);
});

test("a session page is an Event with the event as superEvent", async ({ request }) => {
  const response = await request.get(`/${orgSlug}/listed-event/sessions/opening`);
  expect(response.status()).toBe(200);
  const [block] = await jsonLdBlocks(response);
  expect(block!.nonce).toBe(cspNonce(response));
  expect(block!.data).toMatchObject({
    "@type": "Event",
    name: "Opening talk",
    description: "Welcome & intro",
    superEvent: { "@type": "Event", name: `Structured listed-event ${suffix}` },
    performer: [{ "@type": "Person", name: "Ada Example" }],
  });
});

test("an online event never exposes its meeting link", async ({ request }) => {
  const response = await request.get(`/${orgSlug}/online-event`);
  const [block] = await jsonLdBlocks(response);
  expect(block!.data).toMatchObject({ eventAttendanceMode: "https://schema.org/OnlineEventAttendanceMode", location: { "@type": "VirtualLocation" } });
  expect(block!.raw).not.toContain("private-room");
});

test("an approval event listed publicly carries data; hidden-link and unlisted pages carry none", async ({ request }) => {
  expect(await jsonLdBlocks(await request.get(`/${orgSlug}/approval-listed`))).toHaveLength(1);
  for (const path of [`/${orgSlug}/hidden-link`, `/${orgSlug}/hidden-link/sessions/hidden-talk`, `/${orgSlug}/approval-unlisted`, `/${orgSlug}/i/${hiddenInstanceId}`]) {
    const response = await request.get(path);
    expect(response.status(), path).toBe(200);
    expect(await response.text(), path).not.toContain("application/ld+json");
  }
});

test("draft, unreleased and invite-only events stay not-found with no structured data", async ({ request }) => {
  await makeEvent("draft-event", { status: EventStatus.DRAFT });
  await makeEvent("unreleased-event", { released: false });
  await makeEvent("invite-event", { privacyType: EventPrivacyType.INVITE_ONLY });
  for (const path of [`/${orgSlug}/draft-event`, `/${orgSlug}/unreleased-event`, `/${orgSlug}/invite-event`]) {
    const response = await request.get(path);
    expect(response.status(), path).toBe(404);
    expect(await response.text(), path).not.toContain("application/ld+json");
  }
});

test("the organisation page is an Organization", async ({ request }) => {
  const response = await request.get(`/${orgSlug}`);
  const blocks = await jsonLdBlocks(response);
  expect(blocks).toHaveLength(1);
  expect(blocks[0]!.data).toMatchObject({ "@type": "Organization", name: `Structured Org ${suffix}`, description: "Monthly community meetups." });
  expect(blocks[0]!.nonce).toBe(cspNonce(response));
});

test("a group page lists only its indexable events as subEvents", async ({ request }) => {
  const response = await request.get(`/${orgSlug}/g/festival`);
  expect(response.status()).toBe(200);
  const [block] = await jsonLdBlocks(response);
  expect(block!.data).toMatchObject({ "@type": "Event", name: `Structured group ${suffix}`, location: { "@type": "Place", name: "Riverside Park" } });
  expect((block!.data.subEvent as Array<{ name: string }>).map((event) => event.name)).toEqual([`Structured group-public ${suffix}`]);
  expect(block!.raw).not.toContain("group-hidden");

  // An unpublished group shows the not-found page, with nothing to index.
  await prisma.eventGroup.updateMany({ where: { organisationId, slug: "festival" }, data: { isPublished: false } });
  const hidden = await request.get(`/${orgSlug}/g/festival`);
  const hiddenHtml = await hidden.text();
  expect(hiddenHtml).not.toContain(`Structured group ${suffix}`);
  expect(hiddenHtml).not.toContain("application/ld+json");
});

test("a public series date is an Event whose superEvent is the EventSeries", async ({ request }) => {
  const response = await request.get(`/${orgSlug}/i/${publicInstanceId}`);
  const [block] = await jsonLdBlocks(response);
  expect(block!.data).toMatchObject({
    "@type": "Event",
    name: `Structured weekly ${suffix}`,
    startDate: "2035-05-10T09:00:00+00:00",
    superEvent: { "@type": "EventSeries", name: `Structured weekly ${suffix}` },
  });
});
