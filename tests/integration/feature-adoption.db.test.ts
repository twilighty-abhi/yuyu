import { randomUUID } from "node:crypto";
import { EventPrivacyType, EventStatus, MembershipRole, RegistrationFieldType, RegistrationMode } from "@prisma/client";
import { afterAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { EVENT_FEATURES, loadFeatureAdoption, type AdoptionData } from "@/lib/featureAdoption";

/*
 * Super admin → Adoption (lib/featureAdoption.ts). The counts are
 * instance-wide, so the test measures what its own rows add: a counted event
 * adds its organisation to each feature it uses, a draft or cancelled event
 * adds nothing, an organisation counts once however many events use a
 * feature, and only recent events count as recent.
 */

const suffix = randomUUID().replace(/-/g, "");
const orgIds: string[] = [];
const userIds: string[] = [];
const DAY = 86_400_000;
let counter = 0;

const feature = (data: AdoptionData, key: string) => data.features.find((row) => row.key === key)!;

async function organisation() {
  counter += 1;
  const org = await prisma.organisation.create({ data: { name: `Adoption ${counter}`, slug: `adoption-${counter}-${suffix}` } });
  orgIds.push(org.id);
  return org.id;
}

async function event(organisationId: string, data: { status?: EventStatus; daysAgo?: number; registrationMode?: RegistrationMode; dailyCheckIn?: boolean; submissionsEnabled?: boolean; questions?: boolean; shortCode?: string } = {}) {
  counter += 1;
  const start = new Date(Date.now() - (data.daysAgo ?? 5) * DAY);
  return prisma.event.create({
    data: {
      organisationId,
      title: `Adoption event ${counter}`,
      slug: `adoption-event-${counter}-${suffix}`,
      startDateTime: start,
      endDateTime: new Date(start.getTime() + 3 * 3_600_000),
      timezone: "UTC",
      status: data.status ?? EventStatus.PUBLISHED,
      privacyType: EventPrivacyType.PUBLIC,
      registrationMode: data.registrationMode ?? RegistrationMode.INDIVIDUAL,
      ...(data.registrationMode === RegistrationMode.TEAM ? { teamMinSize: 1, teamMaxSize: 4 } : {}),
      dailyCheckIn: data.dailyCheckIn ?? false,
      submissionsEnabled: data.submissionsEnabled ?? false,
      shortCode: data.shortCode ?? null,
      page: { create: { isPublished: data.status !== EventStatus.DRAFT } },
      ...(data.questions ? { registrationForm: { create: { fields: { create: [{ key: "size", label: "Size", type: RegistrationFieldType.RADIO, options: ["S", "M"] }] } } } } : {}),
    },
  });
}

afterAll(async () => {
  await prisma.event.deleteMany({ where: { organisationId: { in: orgIds } } });
  await prisma.eventSeries.deleteMany({ where: { organisationId: { in: orgIds } } });
  await prisma.auditEvent.deleteMany({ where: { organisationId: { in: orgIds } } });
  await prisma.organisation.deleteMany({ where: { id: { in: orgIds } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
});

describe("loadFeatureAdoption", () => {
  it("has one row per feature with a unique key", async () => {
    const data = await loadFeatureAdoption();
    const keys = data.features.map((row) => row.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toEqual(expect.arrayContaining([...EVENT_FEATURES.map((row) => row.key), "series", "eventGroups", "webhooks", "api"]));
  });

  it("counts organisations and recent events per feature from counted events only", async () => {
    const before = await loadFeatureAdoption();

    const teams = await organisation();
    await event(teams, { registrationMode: RegistrationMode.TEAM, questions: true, shortCode: `Ad${suffix.slice(0, 5)}`.slice(0, 7) });
    // A second team event in the same organisation, long ago: one organisation, one recent event.
    await event(teams, { registrationMode: RegistrationMode.TEAM, daysAgo: 400 });
    const drafts = await organisation();
    await event(drafts, { status: EventStatus.DRAFT, registrationMode: RegistrationMode.TEAM, submissionsEnabled: true });
    await event(drafts, { status: EventStatus.CANCELLED, dailyCheckIn: true });
    const series = await organisation();
    await prisma.eventSeries.create({
      data: {
        organisationId: series,
        title: "Weekly",
        slug: `weekly-${suffix}`,
        recurrenceRule: "FREQ=WEEKLY",
        timezone: "UTC",
        status: EventStatus.PUBLISHED,
        instances: { create: [{ startDateTime: new Date(Date.now() - 3 * DAY), endDateTime: new Date(Date.now() - 3 * DAY + 3_600_000) }] },
      },
    });
    const actor = await prisma.user.create({ data: { email: `adoption-${suffix}@example.test`, emailVerified: new Date(), memberships: { create: { organisationId: teams, role: MembershipRole.OWNER } } } });
    userIds.push(actor.id);
    await prisma.auditEvent.create({ data: { action: "EVENT_UPDATED", actorUserId: actor.id, organisationId: teams } });

    const after = await loadFeatureAdoption();
    // The team organisation and the series organisation have counted events; the drafts one doesn't.
    expect(after.organisationsWithEvents - before.organisationsWithEvents).toBe(2);
    expect(after.activeOrganisations - before.activeOrganisations).toBe(2);
    expect(after.recentEvents - before.recentEvents).toBe(1);
    expect(after.activeOrganisers.week - before.activeOrganisers.week).toBe(1);
    expect(feature(after, "teams").organisations - feature(before, "teams").organisations).toBe(1);
    expect(feature(after, "teams").recent! - feature(before, "teams").recent!).toBe(1);
    expect(feature(after, "questions").organisations - feature(before, "questions").organisations).toBe(1);
    expect(feature(after, "shortLink").organisations - feature(before, "shortLink").organisations).toBe(1);
    expect(feature(after, "judging").organisations - feature(before, "judging").organisations).toBe(0);
    expect(feature(after, "daily").organisations - feature(before, "daily").organisations).toBe(0);
    expect(feature(after, "series").organisations - feature(before, "series").organisations).toBe(1);
    expect(feature(after, "series").recent! - feature(before, "series").recent!).toBe(1);
  });
});
