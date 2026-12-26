import { randomUUID } from "node:crypto";
import { EventPermission, EventPrivacyType, EventStatus, MembershipRole, RegistrationFieldType, RegistrationMode } from "@prisma/client";
import { afterAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import { EVENT_FEATURES, loadFeatureAdoption, type AdoptionData } from "@/lib/featureAdoption";

/*
 * Super admin → Adoption (lib/featureAdoption.ts). The counts are
 * instance-wide, so the test measures what its own rows add: a counted event
 * adds its organisation to each feature it uses, a draft or cancelled event
 * adds nothing, an organisation counts once however many events use a
 * feature, and only recent events count as recent. It also reads the
 * instance's "Page visits" switch fresh, so the page says whether counting is on.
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

async function event(organisationId: string, data: { status?: EventStatus; daysAgo?: number; registrationMode?: RegistrationMode; dailyCheckIn?: boolean; submissionsEnabled?: boolean; questions?: boolean; shortCode?: string; visits?: boolean } = {}) {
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
      // One day of counted page visits (lib/pageAnalytics keeps daily totals only).
      ...(data.visits ? { pageDailyStats: { create: { day: new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate())), views: 3, visitors: 2 } } } : {}),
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
    expect(keys).toEqual(expect.arrayContaining([...EVENT_FEATURES.map((row) => row.key), "series", "eventGroups", "webhooks", "api", "apiWiderReads", "walletPasses", "walletLiveUpdates", "apiPeopleReads", "apiWrites", "retention", "customRoles", "coOrganiserPresets", "mcp", "mcpChanges", "mcpOAuth"]));
  });

  it("counts organisations with AI assistants (MCP) on and their recent calls", async () => {
    const before = await loadFeatureAdoption();
    const on = await organisation();
    const off = await organisation();
    await prisma.organisationMcpSettings.create({ data: { organisationId: on, enabled: true, toolGroups: ["events"] } });
    await prisma.organisationMcpSettings.create({ data: { organisationId: off, enabled: false, toolGroups: ["events"] } });
    const today = new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`);
    await prisma.mcpUsageDay.createMany({ data: [
      { organisationId: on, day: today, tool: "list_events", calls: 4 },
      { organisationId: on, day: new Date(today.getTime() - 200 * 24 * 60 * 60_000), tool: "list_events", calls: 9 },
    ] });
    const after = await loadFeatureAdoption();
    expect(feature(after, "mcp").organisations - feature(before, "mcp").organisations).toBe(1);
    expect(feature(after, "mcp").recent! - feature(before, "mcp").recent!).toBe(4);
    expect(feature(after, "mcp").recentLabel).toBe("calls");
  });

  it("counts organisations that let AI assistants change data, and drafts assistants saved", async () => {
    const before = await loadFeatureAdoption();
    const changes = await organisation();
    const readsOnly = await organisation();
    const switchedOff = await organisation();
    await prisma.organisationMcpSettings.createMany({ data: [
      { organisationId: changes, enabled: true, toolGroups: ["events", "email_template_changes"] },
      { organisationId: readsOnly, enabled: true, toolGroups: ["events", "registrations", "email_templates"] },
      { organisationId: switchedOff, enabled: false, toolGroups: ["registration_changes"] },
    ] });
    const client = await prisma.apiClient.create({ data: { organisationId: changes, name: "Drafting assistant" } });
    await prisma.auditEvent.create({ data: { action: "EMAIL_TEMPLATE_DRAFT_SAVED", actorApiClientId: client.id, organisationId: changes } });
    const after = await loadFeatureAdoption();
    expect(feature(after, "mcpChanges")).toMatchObject({ group: "Organisation", recentLabel: "email drafts saved" });
    expect(feature(after, "mcpChanges").organisations - feature(before, "mcpChanges").organisations).toBe(1);
    expect(feature(after, "mcpChanges").recent! - feature(before, "mcpChanges").recent!).toBe(1);
  });

  it("counts organisations with assistants members connected by signing in", async () => {
    const before = await loadFeatureAdoption();
    const org = await organisation();
    const user = await prisma.user.create({ data: { email: `adoption-oauth-${randomUUID()}@example.test` } });
    userIds.push(user.id);
    const client = await prisma.mcpOAuthClient.create({ data: { clientId: `ymcc_${randomUUID().replace(/-/g, "").padEnd(43, "a").slice(0, 43)}`, tokenEndpointAuthMethod: "none", clientName: "Adoption assistant", redirectUris: ["https://assistant.example/cb"] } });
    const later = new Date(Date.now() + 60 * 60_000);
    for (const revokedAt of [null, null, new Date()]) {
      await prisma.mcpOAuthGrant.create({ data: { clientId: client.id, userId: user.id, organisationId: org, scopes: ["mcp:use"], resource: "https://yuyu.test/api/mcp", sessionVersion: 0, accessTokenHash: randomUUID(), accessExpiresAt: later, refreshTokenHash: randomUUID(), refreshExpiresAt: later, endsAt: later, revokedAt } });
    }
    const after = await loadFeatureAdoption();
    expect(feature(after, "mcpOAuth").organisations - feature(before, "mcpOAuth").organisations).toBe(1);
    expect(feature(after, "mcpOAuth").recent! - feature(before, "mcpOAuth").recent!).toBe(3);
    expect(feature(after, "mcpOAuth").recentLabel).toBe("connections");
    await prisma.mcpOAuthClient.delete({ where: { id: client.id } });
  });

  it("counts organisations with active custom roles and with co-organiser presets", async () => {
    const before = await loadFeatureAdoption();
    const withRoles = await organisation();
    await prisma.organisationRole.create({ data: { organisationId: withRoles, name: "Door team", permissions: ["guests.manage"] } });
    await prisma.organisationRole.create({ data: { organisationId: withRoles, name: "Comms", permissions: ["guests.email"] } });
    // An organisation whose only role is archived doesn't count as using custom roles.
    const archivedOnly = await organisation();
    await prisma.organisationRole.create({ data: { organisationId: archivedOnly, name: "Old", permissions: [], archivedAt: new Date() } });
    await prisma.collaboratorPreset.create({ data: { organisationId: archivedOnly, name: "Door volunteer", permissions: [EventPermission.CHECK_IN] } });
    const after = await loadFeatureAdoption();
    expect(feature(after, "customRoles").organisations - feature(before, "customRoles").organisations).toBe(1);
    expect(feature(after, "customRoles").recent! - feature(before, "customRoles").recent!).toBe(3);
    expect(feature(after, "coOrganiserPresets").organisations - feature(before, "coOrganiserPresets").organisations).toBe(1);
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

  it("counts organisations with an API client that reads series, programme, teams or feedback", async () => {
    const before = await loadFeatureAdoption();
    const wider = await organisation();
    await prisma.apiClient.create({ data: { organisationId: wider, name: "Programme display", scopes: { create: [{ scope: "programme:read" }, { scope: "events:read" }] } } });
    await prisma.apiClient.create({ data: { organisationId: wider, name: "Feedback sync", scopes: { create: { scope: "feedback:read" } } } });
    const eventsOnly = await organisation();
    await prisma.apiClient.create({ data: { organisationId: eventsOnly, name: "Events only", scopes: { create: { scope: "events:read" } } } });

    const after = await loadFeatureAdoption();
    expect(feature(after, "apiWiderReads")).toMatchObject({ group: "Organisation" });
    expect(feature(after, "apiWiderReads").organisations - feature(before, "apiWiderReads").organisations).toBe(1);
    expect(feature(after, "apiWiderReads").recent! - feature(before, "apiWiderReads").recent!).toBe(2);
    expect(feature(after, "api").organisations - feature(before, "api").organisations).toBe(2);
  });

  it("counts organisations with an API client that reads registrations, contact details, answers or check-ins", async () => {
    const before = await loadFeatureAdoption();
    const people = await organisation();
    await prisma.apiClient.create({ data: { organisationId: people, name: "Badge printer", scopes: { create: [{ scope: "registrations:read" }, { scope: "participants:contact:read" }] } } });
    await prisma.apiClient.create({ data: { organisationId: people, name: "Door sync", scopes: { create: { scope: "checkins:read" } } } });
    const programmeOnly = await organisation();
    await prisma.apiClient.create({ data: { organisationId: programmeOnly, name: "Lobby screen", scopes: { create: { scope: "programme:read" } } } });

    const after = await loadFeatureAdoption();
    expect(feature(after, "apiPeopleReads")).toMatchObject({ group: "Organisation" });
    expect(feature(after, "apiPeopleReads").organisations - feature(before, "apiPeopleReads").organisations).toBe(1);
    expect(feature(after, "apiPeopleReads").recent! - feature(before, "apiPeopleReads").recent!).toBe(2);
  });

  it("counts organisations with an API client that may change data, and the changes API clients made", async () => {
    const before = await loadFeatureAdoption();
    const writer = await organisation();
    const client = await prisma.apiClient.create({ data: { organisationId: writer, name: "Registration sync", scopes: { create: [{ scope: "registrations:write" }, { scope: "events:read" }] } } });
    await prisma.apiClient.create({ data: { organisationId: writer, name: "Door sync", scopes: { create: { scope: "checkins:write" } } } });
    const readOnly = await organisation();
    await prisma.apiClient.create({ data: { organisationId: readOnly, name: "Reader", scopes: { create: { scope: "registrations:read" } } } });
    await prisma.auditEvent.createMany({ data: [
      { action: "MANUAL_RSVP_CREATED", actorApiClientId: client.id, organisationId: writer },
      { action: "CHECK_IN_RECORDED", actorApiClientId: client.id, organisationId: writer },
    ] });

    const after = await loadFeatureAdoption();
    expect(feature(after, "apiWrites")).toMatchObject({ group: "Organisation", recentLabel: "changes made" });
    expect(feature(after, "apiWrites").organisations - feature(before, "apiWrites").organisations).toBe(1);
    expect(feature(after, "apiWrites").recent! - feature(before, "apiWrites").recent!).toBe(2);
  });

  it("counts organisations whose counted events had page visits, recent by the event's start", async () => {
    const before = await loadFeatureAdoption();

    // Two events with visits in one organisation: one organisation, and only the recent event is recent.
    const counted = await organisation();
    await event(counted, { visits: true });
    await event(counted, { visits: true, daysAgo: 400 });
    // Visits on an old event only: the organisation counts, nothing is recent.
    const old = await organisation();
    await event(old, { visits: true, daysAgo: 200 });
    // A counted event without visits, and drafts or cancelled events with them, add nothing.
    const none = await organisation();
    await event(none);
    await event(none, { status: EventStatus.DRAFT, visits: true });
    await event(none, { status: EventStatus.CANCELLED, visits: true });

    const after = await loadFeatureAdoption();
    expect(feature(after, "pageVisits")).toMatchObject({ label: "Page visits counted", group: "Organising" });
    expect(feature(after, "pageVisits").organisations - feature(before, "pageVisits").organisations).toBe(2);
    expect(feature(after, "pageVisits").recent! - feature(before, "pageVisits").recent!).toBe(1);
  });

  it("counts organisations with events listed for search engines (structured data)", async () => {
    const before = await loadFeatureAdoption();

    const listed = await organisation();
    await event(listed);
    await event(listed, { daysAgo: 400 });
    // Hidden-link, invite-only, unlisted approval, offline (HIDDEN) and draft events are never indexed.
    const unlisted = await organisation();
    for (const privacyType of [EventPrivacyType.HIDDEN_LINK, EventPrivacyType.INVITE_ONLY, EventPrivacyType.APPROVAL_REQUIRED]) {
      const row = await event(unlisted);
      await prisma.event.update({ where: { id: row.id }, data: { privacyType } });
    }
    await event(unlisted, { status: EventStatus.HIDDEN });
    await event(unlisted, { status: EventStatus.DRAFT });

    const after = await loadFeatureAdoption();
    expect(feature(after, "structuredData")).toMatchObject({ label: "Listed for search engines", group: "Organising" });
    expect(feature(after, "structuredData").organisations - feature(before, "structuredData").organisations).toBe(1);
    expect(feature(after, "structuredData").recent! - feature(before, "structuredData").recent!).toBe(1);
  });

  it("counts now and next screen settings only while a notice or a display link is in use", async () => {
    const before = await loadFeatureAdoption();

    // A notice in one organisation, a display link in another.
    const notice = await organisation();
    const noticeEvent = await event(notice);
    await prisma.eventNowScreen.create({ data: { eventId: noticeEvent.id, notice: "Doors open at ten" } });
    const link = await organisation();
    const linkEvent = await event(link, { daysAgo: 400 });
    await prisma.eventNowScreen.create({ data: { eventId: linkEvent.id, displayTokenHash: "a".repeat(64), displayTokenCreatedAt: new Date() } });
    // Settings that were cleared again (no notice, link turned off) leave a row that doesn't count.
    const cleared = await organisation();
    const clearedEvent = await event(cleared);
    await prisma.eventNowScreen.create({ data: { eventId: clearedEvent.id, notice: "", displayTokenHash: null, displayTokenCreatedAt: null } });

    const after = await loadFeatureAdoption();
    expect(feature(after, "nowScreen")).toMatchObject({ label: "Now and next screen settings", group: "On the day" });
    expect(feature(after, "nowScreen").organisations - feature(before, "nowScreen").organisations).toBe(2);
    expect(feature(after, "nowScreen").recent! - feature(before, "nowScreen").recent!).toBe(1);
  });

  it("counts a call for speakers once it has been opened, never a draft", async () => {
    const before = await loadFeatureAdoption();
    const open = await organisation();
    await prisma.speakerCall.create({ data: { eventId: (await event(open)).id, status: "OPEN" } });
    const closed = await organisation();
    await prisma.speakerCall.create({ data: { eventId: (await event(closed, { daysAgo: 400 })).id, status: "CLOSED" } });
    const draft = await organisation();
    await prisma.speakerCall.create({ data: { eventId: (await event(draft)).id } });

    const after = await loadFeatureAdoption();
    expect(feature(after, "speakerCall")).toMatchObject({ label: "Call for speakers", group: "Organising" });
    expect(feature(after, "speakerCall").organisations - feature(before, "speakerCall").organisations).toBe(2);
    expect(feature(after, "speakerCall").recent! - feature(before, "speakerCall").recent!).toBe(1);
  });

  it("counts proposal review once a review is written, not for proposals alone", async () => {
    const before = await loadFeatureAdoption();
    const reviewer = await prisma.user.create({ data: { email: `adoption-reviewer-${suffix}@example.test` } });
    userIds.push(reviewer.id);
    const proposal = (call: { id: string }, title: string) => ({ callId: call.id, title, submitterName: "Sam Example", submitterEmail: `sam-${randomUUID()}@example.test`, submittedAt: new Date() });
    const reviewed = await organisation();
    const reviewedCall = await prisma.speakerCall.create({ data: { eventId: (await event(reviewed)).id, status: "CLOSED" } });
    const reviewedProposal = await prisma.speakerProposal.create({ data: proposal(reviewedCall, "Reviewed talk") });
    await prisma.proposalReview.create({ data: { proposalId: reviewedProposal.id, reviewerUserId: reviewer.id, score: 4 } });
    const unreviewed = await organisation();
    const unreviewedCall = await prisma.speakerCall.create({ data: { eventId: (await event(unreviewed)).id, status: "OPEN" } });
    await prisma.speakerProposal.create({ data: proposal(unreviewedCall, "Waiting talk") });

    const after = await loadFeatureAdoption();
    expect(feature(after, "proposalReview")).toMatchObject({ label: "Proposal review", group: "Organising" });
    expect(feature(after, "proposalReview").organisations - feature(before, "proposalReview").organisations).toBe(1);
  });

  it("counts proposal decisions once one is sent, not while it is only set", async () => {
    const before = await loadFeatureAdoption();
    const proposal = (call: { id: string }, title: string) => ({ callId: call.id, title, submitterName: "Sam Example", submitterEmail: `sam-${randomUUID()}@example.test`, submittedAt: new Date() });
    const sent = await organisation();
    const sentCall = await prisma.speakerCall.create({ data: { eventId: (await event(sent)).id, status: "CLOSED" } });
    await prisma.speakerProposal.create({ data: { ...proposal(sentCall, "Accepted talk"), status: "ACCEPTED", decisionSentAt: new Date() } });
    const pending = await organisation();
    const pendingCall = await prisma.speakerCall.create({ data: { eventId: (await event(pending)).id, status: "CLOSED" } });
    await prisma.speakerProposal.create({ data: { ...proposal(pendingCall, "Pending talk"), decision: "ACCEPTED" } });

    const after = await loadFeatureAdoption();
    expect(feature(after, "proposalDecisions")).toMatchObject({ label: "Proposal decisions", group: "Organising" });
    expect(feature(after, "proposalDecisions").organisations - feature(before, "proposalDecisions").organisations).toBe(1);
  });

  it("says whether page visit counting is on, read fresh from the instance settings", async () => {
    const saved = await prisma.instanceSetting.findUnique({ where: { id: INSTANCE_SETTINGS_ID }, select: { pageAnalyticsEnabled: true } });
    try {
      await prisma.instanceSetting.upsert({ where: { id: INSTANCE_SETTINGS_ID }, create: { id: INSTANCE_SETTINGS_ID, pageAnalyticsEnabled: false }, update: { pageAnalyticsEnabled: false } });
      expect((await loadFeatureAdoption()).pageAnalyticsEnabled).toBe(false);
      await prisma.instanceSetting.update({ where: { id: INSTANCE_SETTINGS_ID }, data: { pageAnalyticsEnabled: true } });
      expect((await loadFeatureAdoption()).pageAnalyticsEnabled).toBe(true);
    } finally {
      await prisma.instanceSetting.update({ where: { id: INSTANCE_SETTINGS_ID }, data: { pageAnalyticsEnabled: saved?.pageAnalyticsEnabled ?? true } });
    }
  });
});
