import "server-only";

import { EventPrivacyType, EventStatus, RegistrationMode, type Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import { DAY_MS } from "@/lib/superAdminInsights";
import { listedEventAudienceWhere } from "@/lib/eventVisibility";
import { API_WRITE_SCOPES, type ApiScope } from "@/lib/api/v1/scopes";
import { MCP_TOOL_GROUPS, MCP_TOOL_GROUP_DEFINITIONS } from "@/lib/mcp/tools";

/*
 * Super admin → Adoption: which Yuyu features organisations use. Read-only
 * counts over existing tables, computed when the page opens; nothing is
 * collected for it. No names, emails, answers or tokens are selected, and
 * every query is a bounded count or a group-by on an indexed column.
 */

/** Events that ran or are live: drafts and cancelled events are left out. */
const COUNTED: Prisma.EventWhereInput = { status: { in: [EventStatus.PUBLISHED, EventStatus.HIDDEN] } };

/** How recent "lately" is for events, organisations and people. */
export const RECENT_DAYS = 90;
export const ACTIVE_DAYS = 30;

export type FeatureGroup = "Registration" | "On the day" | "After the event" | "Organising";

/** A feature used on an event: an organisation uses it when any of its counted events does. */
type EventFeature = { key: string; label: string; group: FeatureGroup; where: Prisma.EventWhereInput };

export const EVENT_FEATURES: EventFeature[] = [
  { key: "questions", label: "Custom registration questions", group: "Registration", where: { registrationForm: { is: { fields: { some: {} } } } } },
  { key: "approval", label: "Approval required", group: "Registration", where: { privacyType: EventPrivacyType.APPROVAL_REQUIRED } },
  { key: "inviteOnly", label: "Invite only", group: "Registration", where: { privacyType: EventPrivacyType.INVITE_ONLY } },
  { key: "teams", label: "Team registration", group: "Registration", where: { registrationMode: RegistrationMode.TEAM } },
  { key: "groups", label: "Part of an event group", group: "Registration", where: { eventGroupId: { not: null } } },
  { key: "programme", label: "Programme sessions", group: "Organising", where: { sessions: { some: {} } } },
  { key: "coOrganisers", label: "Co-organisers", group: "Organising", where: { collaborators: { some: {} } } },
  { key: "crew", label: "Event crew", group: "Organising", where: { crewMembers: { some: {} } } },
  // Volunteer shifts (docs/VOLUNTEER_SHIFTS.md): at least one shift planned.
  { key: "volunteerShifts", label: "Volunteer shifts", group: "Organising", where: { crewShifts: { some: {} } } },
  { key: "shortLink", label: "Short link", group: "Organising", where: { shortCode: { not: null } } },
  { key: "broadcasts", label: "Emails to guests", group: "Organising", where: { broadcasts: { some: {} } } },
  { key: "attendance", label: "Are you still coming?", group: "Organising", where: { attendanceChecks: { some: {} } } },
  // Follow an organisation (docs/FOLLOWERS.md): the organiser emailed followers about this event.
  { key: "followersTold", label: "Followers told about the event", group: "Organising", where: { followersNotifiedAt: { not: null } } },
  // Daily totals only (lib/pageAnalytics): a row means the event's page had counted visits.
  { key: "pageVisits", label: "Page visits counted", group: "Organising", where: { pageDailyStats: { some: {} } } },
  // Structured data (lib/structuredData.ts) is on every page search engines may
  // index: live, released and listed (Everyone, or approval with listing on).
  { key: "structuredData", label: "Listed for search engines", group: "Organising", where: { status: EventStatus.PUBLISHED, page: { is: { isPublished: true } }, AND: [listedEventAudienceWhere] } },
  // Share kits (docs/FEATURES.md): a visit counted through a speaker, sponsor or guest share link.
  { key: "shareKits", label: "Share kit links visited", group: "Organising", where: { trafficSources: { some: { medium: "social", source: { in: ["speaker", "sponsor", "attendee"] } } } } },
  // Personal agendas (docs/FEATURES.md): the organiser turned them on for the event (off by default).
  { key: "personalAgenda", label: "Personal agendas", group: "On the day", where: { page: { is: { agendaEnabled: true } } } },
  // Call for speakers (docs/SPEAKER_CALL.md): a call that has been opened at least once (a draft alone doesn't count).
  { key: "speakerCall", label: "Call for speakers", group: "Organising", where: { speakerCall: { is: { status: { not: "DRAFT" } } } } },
  // Proposal review (docs/SPEAKER_CALL.md): at least one review written on the call's proposals.
  { key: "proposalReview", label: "Proposal review", group: "Organising", where: { speakerCall: { is: { proposals: { some: { reviews: { some: {} } } } } } } },
  // Proposal decisions (docs/SPEAKER_CALL.md): an organiser sent at least one decision with Send decisions.
  { key: "proposalDecisions", label: "Proposal decisions", group: "Organising", where: { speakerCall: { is: { proposals: { some: { decisionSentAt: { not: null } } } } } } },
  // Sponsor portal (docs/SPONSOR_PORTAL.md): a sponsor contact was invited to the portal.
  { key: "sponsorPortal", label: "Sponsor portal", group: "Organising", where: { sponsors: { some: { contacts: { some: { invitedAt: { not: null } } } } } } },
  // Sponsor staff passes (docs/SPONSOR_PORTAL.md, "Staff passes"): a sponsor named someone for a staff pass.
  { key: "sponsorStaffPasses", label: "Sponsor staff passes", group: "Organising", where: { sponsors: { some: { staffPasses: { some: {} } } } } },
  // Sponsor leads (docs/SPONSOR_PORTAL.md, "Leads"): lead capture is on for a sponsor, or a guest shared with one.
  { key: "sponsorLeads", label: "Sponsor lead capture", group: "Organising", where: { sponsors: { some: { OR: [{ boothCode: { not: null } }, { leads: { some: {} } }] } } } },
  // Speaker portal (docs/SPEAKER_PORTAL.md): a speaker was invited to the portal.
  { key: "speakerPortal", label: "Speaker portal", group: "Organising", where: { speakers: { some: { invitedAt: { not: null } } } } },
  // Speaker tickets (docs/SPEAKER_PORTAL.md, "Speaker tickets"): a speaker holds a ticket outside capacity.
  { key: "speakerTickets", label: "Speaker tickets", group: "Organising", where: { speakers: { some: { tickets: { some: {} } } } } },
  // Sponsor reports (docs/SPONSOR_PORTAL.md, "Report"): an organiser showed a sponsor its report in the portal.
  { key: "sponsorReports", label: "Sponsor reports shared", group: "Organising", where: { sponsors: { some: { reportShared: true } } } },
  { key: "station", label: "Door station", group: "On the day", where: { checkInStationPinHash: { not: null } } },
  // Organisers' own lists; session lists (docs/SESSION_CHECK_IN.md) count under "sessionCheckIn".
  { key: "lists", label: "Custom check-in lists", group: "On the day", where: { checkInLists: { some: { sessionId: null } } } },
  // Session check-in (docs/SESSION_CHECK_IN.md): tracking turned on for the event (off by default).
  { key: "sessionCheckIn", label: "Session check-in", group: "On the day", where: { sessionCheckIn: true } },
  // Check-in lists and room mode in the Yuyu app (mobile contract 1.9.0): a list check-in made from the app,
  // counted from the immutable list history so an undo or a later web re-check-in doesn't remove it.
  { key: "listsInApp", label: "Check-in lists in the Yuyu app", group: "On the day", where: { checkInLists: { some: { history: { some: { action: "CHECKED_IN", source: { in: ["mobile-scan", "mobile-manual"] } } } } } } },
  { key: "daily", label: "Check-in each day", group: "On the day", where: { dailyCheckIn: true } },
  // On-the-spot registration outside a group (docs/FEATURES.md): walk-ins turned on, and a door registration QR made.
  { key: "standaloneWalkIns", label: "Walk-ins outside a group", group: "On the day", where: { eventGroupId: null, entryMode: { not: "REGISTRATION_ONLY" } } },
  { key: "doorRegistration", label: "Door registration QR", group: "On the day", where: { doorRegistration: { isNot: null } } },
  // A screen notice or a display link in use now. The row stays after both are cleared, so it alone
  // doesn't count; opening /now records nothing.
  { key: "nowScreen", label: "Now and next screen settings", group: "On the day", where: { nowScreen: { is: { OR: [{ notice: { not: "" } }, { displayTokenHash: { not: null } }] } } } },
  // Wallet passes (docs/WALLET_PASSES.md): venue coordinates put the pass on the lock screen.
  { key: "venueCoordinates", label: "Venue coordinates for wallet passes", group: "On the day", where: { latitude: { not: null } } },
  { key: "badgeDesign", label: "Shared badge design", group: "On the day", where: { badgeDesign: { isNot: null } } },
  { key: "badgePrint", label: "Bulk badge printing", group: "On the day", where: { badgePrints: { some: {} } } },
  { key: "feedback", label: "Feedback form", group: "After the event", where: { feedbackForm: { isNot: null } } },
  { key: "certificates", label: "Certificates", group: "After the event", where: { feedbackForm: { is: { certificateEnabled: true } } } },
  { key: "judging", label: "Hackathon submissions and judging", group: "After the event", where: { submissionsEnabled: true } },
];

/** Machine API scopes that read beyond events and participants (docs/API.md). */
export const API_WIDER_READ_SCOPES: ApiScope[] = ["series:read", "programme:read", "teams:read", "feedback:read"];

/** Machine API scopes that read registrations, contact details, answers or check-in changes (docs/API.md). */
export const API_PEOPLE_READ_SCOPES: ApiScope[] = ["registrations:read", "participants:contact:read", "participants:answers:read", "checkins:read"];

export type FeatureRow = {
  key: string;
  label: string;
  group: FeatureGroup | "Organisation";
  /** Organisations that have used it at least once. */
  organisations: number;
  /** Events (or, for organisation features, new items) in the last RECENT_DAYS days. */
  recent: number | null;
  /** For organisation features, what `recent` counts when not new items ("new" by default). */
  recentLabel?: string;
};

export type AdoptionData = {
  /** Organisations with at least one counted event or series. */
  organisationsWithEvents: number;
  /** Organisations with an event or series date that started in the last ACTIVE_DAYS days. */
  activeOrganisations: number;
  /** Counted events that started in the last RECENT_DAYS days. */
  recentEvents: number;
  /** People who changed something in an organisation (audited actions) in the last 7 and 28 days. */
  activeOrganisers: { week: number; month: number };
  /** People signed in to the Yuyu app in the last ACTIVE_DAYS days. */
  appUsers: number;
  /**
   * Self-service account lifecycle (docs/ACCOUNT_DELETION.md): accounts waiting to
   * be deleted now, and accounts deleted and email addresses changed in the last
   * RECENT_DAYS days (audit counts only).
   */
  accountLifecycle: { pendingDeletions: number; deletedRecently: number; emailChangesRecently: number };
  /**
   * Guests' data requests (/my-data, docs/ACCOUNT_DELETION.md#guests-without-an-account):
   * links emailed and organisations' records anonymised on a guest's request in
   * the last RECENT_DAYS days (audit counts only; the audit rows hold no address).
   */
  guestDataRequests: { linksSent: number; removals: number };
  /** Personal calendar feed links (docs/FEATURES.md, "Calendar feeds"): turned on, and read by a calendar app in the last ACTIVE_DAYS days. */
  calendarFeeds: { links: number; used: number };
  /** Push notification devices (docs/PUSH_NOTIFICATIONS.md): all of them, those a guest turned on from a ticket page, and the Yuyu apps' phones (part 2). */
  pushDevices: { total: number; tickets: number; apps: number };
  /** Super admin → Settings → "Page visits": whether visits are counted on this instance now. */
  pageAnalyticsEnabled: boolean;
  /** Super admin → Email → Bounce mailbox (docs/EMAIL_BOUNCES.md, source 2): on or off, and bounces and complaints it first recorded in the last RECENT_DAYS days. */
  bounceMailbox: { enabled: boolean; recorded: number };
  features: FeatureRow[];
};

/** Distinct organisations among events matching `where`. */
async function organisationsUsing(where: Prisma.EventWhereInput) {
  const groups = await prisma.event.groupBy({ by: ["organisationId"], where: { AND: [COUNTED, where] } });
  return groups.length;
}

export async function loadFeatureAdoption(now = new Date()): Promise<AdoptionData> {
  const recentSince = new Date(now.getTime() - RECENT_DAYS * DAY_MS);
  const activeSince = new Date(now.getTime() - ACTIVE_DAYS * DAY_MS);
  const recentEvent: Prisma.EventWhereInput = { startDateTime: { gte: recentSince, lte: now } };

  const [withEvents, withSeries, activeEventOrgs, activeSeriesOrgs, recentEvents, weekActors, monthActors, appUsers, settings] = await Promise.all([
    prisma.event.groupBy({ by: ["organisationId"], where: COUNTED }),
    prisma.eventSeries.groupBy({ by: ["organisationId"], where: { status: { in: [EventStatus.PUBLISHED, EventStatus.HIDDEN] } } }),
    prisma.event.groupBy({ by: ["organisationId"], where: { AND: [COUNTED, { startDateTime: { gte: activeSince, lte: now } }] } }),
    prisma.eventSeries.groupBy({ by: ["organisationId"], where: { instances: { some: { startDateTime: { gte: activeSince, lte: now } } } } }),
    prisma.event.count({ where: { AND: [COUNTED, recentEvent] } }),
    prisma.auditEvent.groupBy({ by: ["actorUserId"], where: { actorUserId: { not: null }, organisationId: { not: null }, createdAt: { gte: new Date(now.getTime() - 7 * DAY_MS) } } }),
    prisma.auditEvent.groupBy({ by: ["actorUserId"], where: { actorUserId: { not: null }, organisationId: { not: null }, createdAt: { gte: new Date(now.getTime() - 28 * DAY_MS) } } }),
    prisma.mobileSession.groupBy({ by: ["userId"], where: { lastUsedAt: { gte: activeSince } } }),
    // Read fresh, like the Settings page, rather than through the request path's short cache.
    prisma.instanceSetting.findUnique({ where: { id: INSTANCE_SETTINGS_ID }, select: { pageAnalyticsEnabled: true, bounceMailboxEnabled: true } }),
  ]);

  const eventRows = await Promise.all(
    EVENT_FEATURES.map(async (feature): Promise<FeatureRow> => {
      const [organisations, recent] = await Promise.all([organisationsUsing(feature.where), prisma.event.count({ where: { AND: [COUNTED, recentEvent, feature.where] } })]);
      return { key: feature.key, label: feature.label, group: feature.group, organisations, recent };
    }),
  );

  // Counts only: the table holds nothing but digests and dates.
  const [calendarFeedLinks, calendarFeedsUsed] = await Promise.all([
    prisma.personalCalendarFeed.count(),
    prisma.personalCalendarFeed.count({ where: { lastUsedAt: { gte: activeSince } } }),
  ]);

  const recentItem = { createdAt: { gte: recentSince } };
  const widerReads = { scopes: { some: { scope: { in: API_WIDER_READ_SCOPES } } } } satisfies Prisma.ApiClientWhereInput;
  const peopleReads = { scopes: { some: { scope: { in: API_PEOPLE_READ_SCOPES } } } } satisfies Prisma.ApiClientWhereInput;
  const [seriesOrgs, seriesRecent, groupOrgs, groupRecent, webhookOrgs, webhookRecent, apiOrgs, apiRecent, apiReadsOrgs, apiReadsRecent, optOutOrgs, optOutRecent, walletOrgs, liveWalletOrgs, liveWalletRecent, apiPeopleOrgs, apiPeopleRecent, integrationOrgs, integrationRecent, retentionOrgs, retentionRecent, followerOrgs, followerRecent] = await Promise.all([
    prisma.eventSeries.groupBy({ by: ["organisationId"] }).then((rows) => rows.length),
    prisma.eventSeries.count({ where: recentItem }),
    prisma.eventGroup.groupBy({ by: ["organisationId"] }).then((rows) => rows.length),
    prisma.eventGroup.count({ where: recentItem }),
    prisma.webhookEndpoint.groupBy({ by: ["organisationId"] }).then((rows) => rows.length),
    prisma.webhookEndpoint.count({ where: recentItem }),
    prisma.apiClient.groupBy({ by: ["organisationId"] }).then((rows) => rows.length),
    prisma.apiClient.count({ where: recentItem }),
    prisma.apiClient.groupBy({ by: ["organisationId"], where: widerReads }).then((rows) => rows.length),
    prisma.apiClient.count({ where: { ...recentItem, ...widerReads } }),
    // Guests who unsubscribed (docs/EMAIL_PREFERENCES.md): counts only, never the email keys.
    prisma.emailPreference.groupBy({ by: ["organisationId"] }).then((rows) => rows.length),
    prisma.emailPreference.count({ where: { optedOutAt: { gte: recentSince } } }),
    // Wallet passes (docs/WALLET_PASSES.md): a switch, so there is no "recent" count.
    prisma.organisation.count({ where: { walletPassesEnabled: true } }),
    // Live wallet passes: passes handed out while live updates were on (still within 30 days of their event).
    prisma.walletPass.groupBy({ by: ["organisationId"] }).then((rows) => rows.length),
    prisma.walletPass.count({ where: recentItem }),
    prisma.apiClient.groupBy({ by: ["organisationId"], where: peopleReads }).then((rows) => rows.length),
    prisma.apiClient.count({ where: { ...recentItem, ...peopleReads } }),
    // Integrations (docs/INTEGRATIONS.md): organisations with a connected account; "recent" counts new syncs.
    prisma.integrationConnection.groupBy({ by: ["organisationId"] }).then((rows) => rows.length),
    prisma.integrationSync.count({ where: recentItem }),
    // Retention policies (docs/RETENTION.md): organisations with a period of their own; recent = organisations
    // whose retention policy removed guests' details lately (no time is kept for when a policy was chosen).
    prisma.organisation.count({ where: { OR: [{ retentionGuestMonths: { not: null } }, { retentionAnswerMonths: { not: null } }, { retentionFeedbackTextMonths: { not: null } }] } }),
    prisma.retentionState.groupBy({ by: ["organisationId"], where: { guestsRemovedAt: { gte: recentSince } } }).then((rows) => rows.length),
    // Followers (docs/FOLLOWERS.md): organisations with a confirmed follower, and follows confirmed lately. Counts only.
    prisma.organisationFollower.groupBy({ by: ["organisationId"], where: { confirmedAt: { not: null } } }).then((rows) => rows.length),
    prisma.organisationFollower.count({ where: { confirmedAt: { gte: recentSince } } }),
  ]);
  // Bounce handling (docs/EMAIL_BOUNCES.md) is automatic: organisations whose
  // email hard-bounced in the period, and how many bounces. Daily counts only.
  // Complaints arrive only from a bounce mailbox or a provider webhook
  // (docs/EMAIL_BOUNCES.md#provider-webhooks): organisations with one in the
  // period, and how many. Daily counts only.
  const [bounceOrgs, bounceRecent, complaintOrgs, complaintRecent] = await Promise.all([
    prisma.emailDeliveryDay.groupBy({ by: ["organisationId"], where: { organisationId: { not: null }, hardBounces: { gt: 0 }, day: { gte: recentSince } } }).then((rows) => rows.length),
    prisma.emailDeliveryDay.aggregate({ where: { organisationId: { not: null }, day: { gte: recentSince } }, _sum: { hardBounces: true } }).then((row) => row._sum.hardBounces ?? 0),
    prisma.emailDeliveryDay.groupBy({ by: ["organisationId"], where: { organisationId: { not: null }, complaints: { gt: 0 }, day: { gte: recentSince } } }).then((rows) => rows.length),
    prisma.emailDeliveryDay.aggregate({ where: { organisationId: { not: null }, day: { gte: recentSince } }, _sum: { complaints: true } }).then((row) => row._sum.complaints ?? 0),
  ]);
  // Suppressions the bounce mailbox recorded first (counts only, never the keys).
  const bounceMailboxRecorded = await prisma.emailSuppression.count({ where: { source: "BOUNCE_MAILBOX", createdAt: { gte: recentSince } } });
  // Notion sync (docs/INTEGRATIONS.md#notion): organisations with a Notion connection; "recent" counts new Notion syncs.
  const [notionOrgs, notionRecent] = await Promise.all([
    prisma.integrationConnection.groupBy({ by: ["organisationId"], where: { provider: "NOTION" } }).then((rows) => rows.length),
    prisma.integrationSync.count({ where: { ...recentItem, connection: { provider: "NOTION" } } }),
  ]);
  const organisationRows: FeatureRow[] = [
    { key: "series", label: "Recurring series", group: "Organisation", organisations: seriesOrgs, recent: seriesRecent },
    { key: "eventGroups", label: "Event groups", group: "Organisation", organisations: groupOrgs, recent: groupRecent },
    { key: "webhooks", label: "Webhooks", group: "Organisation", organisations: webhookOrgs, recent: webhookRecent },
    { key: "api", label: "API access", group: "Organisation", organisations: apiOrgs, recent: apiRecent },
    { key: "apiWiderReads", label: "API: series, programme, teams or feedback", group: "Organisation", organisations: apiReadsOrgs, recent: apiReadsRecent },
    { key: "emailOptOuts", label: "Guests unsubscribed from emails", group: "Organisation", organisations: optOutOrgs, recent: optOutRecent },
    { key: "walletPasses", label: "Wallet passes", group: "Organisation", organisations: walletOrgs, recent: null },
    { key: "walletLiveUpdates", label: "Wallet passes kept up to date", group: "Organisation", organisations: liveWalletOrgs, recent: liveWalletRecent },
    { key: "integrations", label: "Google Sheets and Notion sync", group: "Organisation", organisations: integrationOrgs, recent: integrationRecent },
    { key: "notionSync", label: "Notion sync", group: "Organisation", organisations: notionOrgs, recent: notionRecent },
    { key: "emailBounces", label: "Email that bounced (hard bounces)", group: "Organisation", organisations: bounceOrgs, recent: bounceRecent },
    { key: "apiPeopleReads", label: "API: registrations, contact details, answers or check-ins", group: "Organisation", organisations: apiPeopleOrgs, recent: apiPeopleRecent },
    { key: "emailComplaints", label: "Email reported as spam (complaints)", group: "Organisation", organisations: complaintOrgs, recent: complaintRecent },
    { key: "retention", label: "Retention policy", group: "Organisation", organisations: retentionOrgs, recent: retentionRecent, recentLabel: "removing details" },
    { key: "followers", label: "Followers", group: "Organisation", organisations: followerOrgs, recent: followerRecent },
  ];
  // Google Sheets sync (docs/INTEGRATIONS.md#google-sheets): organisations with a Google account connected; recent = new Google Sheets syncs.
  const [sheetsOrgs, sheetsRecent] = await Promise.all([
    prisma.integrationConnection.groupBy({ by: ["organisationId"], where: { provider: "GOOGLE_SHEETS" } }).then((rows) => rows.length),
    prisma.integrationSync.count({ where: { ...recentItem, connection: { provider: "GOOGLE_SHEETS" } } }),
  ]);
  organisationRows.push({ key: "googleSheets", label: "Google Sheets sync", group: "Organisation", organisations: sheetsOrgs, recent: sheetsRecent });
  // Custom roles (active ones) and co-organiser presets (docs/PERMISSIONS.md#custom-roles).
  const [customRoleOrgs, customRoleRecent, presetOrgs, presetRecent] = await Promise.all([
    prisma.organisationRole.groupBy({ by: ["organisationId"], where: { archivedAt: null } }).then((rows) => rows.length),
    prisma.organisationRole.count({ where: recentItem }),
    prisma.collaboratorPreset.groupBy({ by: ["organisationId"] }).then((rows) => rows.length),
    prisma.collaboratorPreset.count({ where: recentItem }),
  ]);
  // Machine API writes (docs/API.md#writes): organisations with a client that may change data; "recent"
  // counts changes API clients made (audit rows with an API client as actor). Counts only.
  const [apiWriteOrgs, apiWriteChanges] = await Promise.all([
    prisma.apiClient.groupBy({ by: ["organisationId"], where: { scopes: { some: { scope: { in: [...API_WRITE_SCOPES] } } } } }).then((rows) => rows.length),
    prisma.auditEvent.count({ where: { actorApiClientId: { not: null }, createdAt: { gte: recentSince } } }),
  ]);
  organisationRows.push({ key: "apiWrites", label: "API: registrations, check-ins or events changed", group: "Organisation", organisations: apiWriteOrgs, recent: apiWriteChanges, recentLabel: "changes made" });
  organisationRows.push(
    { key: "customRoles", label: "Custom roles", group: "Organisation", organisations: customRoleOrgs, recent: customRoleRecent },
    { key: "coOrganiserPresets", label: "Co-organiser presets", group: "Organisation", organisations: presetOrgs, recent: presetRecent },
  );
  // Push notifications (docs/PUSH_NOTIFICATIONS.md): organisations whose organisers pressed "Send push"
  // (audit rows, counts only), and how many sends lately. Devices are counted in `pushDevices`.
  const [pushSendOrgs, pushSendsRecent, pushDeviceCount, pushTicketDevices, pushAppDevices] = await Promise.all([
    prisma.auditEvent.groupBy({ by: ["organisationId"], where: { action: "EVENT_PUSH_QUEUED", organisationId: { not: null } } }).then((rows) => rows.length),
    prisma.auditEvent.count({ where: { action: "EVENT_PUSH_QUEUED", createdAt: { gte: recentSince } } }),
    prisma.pushSubscription.count(),
    prisma.pushSubscription.count({ where: { rsvpId: { not: null } } }),
    prisma.pushSubscription.count({ where: { platform: { in: ["android", "ios"] } } }),
  ]);
  organisationRows.push({ key: "pushSends", label: "Push messages to guests", group: "Organisation", organisations: pushSendOrgs, recent: pushSendsRecent, recentLabel: "sends" });
  // AI assistants (docs/MCP.md): organisations with MCP turned on, and MCP calls in the period. Daily counts only.
  const [mcpOrgs, mcpRecentCalls] = await Promise.all([
    prisma.organisationMcpSettings.count({ where: { enabled: true } }),
    prisma.mcpUsageDay.aggregate({ where: { day: { gte: recentSince } }, _sum: { calls: true } }).then((row) => row._sum.calls ?? 0),
  ]);
  organisationRows.push({ key: "mcp", label: "AI assistants (MCP)", group: "Organisation", organisations: mcpOrgs, recent: mcpRecentCalls, recentLabel: "calls" });
  // AI assistants that may change data (MCP part B): organisations with MCP on and a "changes data" group
  // allowed; "recent" counts email template drafts assistants saved. Counts only.
  const [mcpChangeOrgs, mcpDraftsSaved] = await Promise.all([
    prisma.organisationMcpSettings.count({ where: { enabled: true, toolGroups: { hasSome: MCP_TOOL_GROUPS.filter((group) => MCP_TOOL_GROUP_DEFINITIONS[group].changesData) } } }),
    prisma.auditEvent.count({ where: { action: "EMAIL_TEMPLATE_DRAFT_SAVED", actorApiClientId: { not: null }, createdAt: { gte: recentSince } } }),
  ]);
  organisationRows.push({ key: "mcpChanges", label: "AI assistants: changes allowed", group: "Organisation", organisations: mcpChangeOrgs, recent: mcpDraftsSaved, recentLabel: "email drafts saved" });
  // Assistants members connected by signing in (MCP OAuth): organisations with a working grant, and connections made in the period.
  const [oauthOrgs, oauthRecent] = await Promise.all([
    prisma.mcpOAuthGrant.findMany({ where: { revokedAt: null, endsAt: { gt: now }, refreshExpiresAt: { gt: now } }, distinct: ["organisationId"], select: { organisationId: true } }).then((rows) => rows.length),
    prisma.mcpOAuthGrant.count({ where: { createdAt: { gte: recentSince } } }),
  ]);
  organisationRows.push({ key: "mcpOAuth", label: "AI assistants connected by members", group: "Organisation", organisations: oauthOrgs, recent: oauthRecent, recentLabel: "connections" });

  const [pendingDeletions, deletedRecently, emailChangesRecently, guestLinksSent, guestRemovals] = await Promise.all([
    prisma.user.count({ where: { deleteScheduledAt: { not: null } } }),
    prisma.auditEvent.count({ where: { action: "ACCOUNT_DELETED", createdAt: { gte: recentSince } } }),
    prisma.auditEvent.count({ where: { action: "ACCOUNT_EMAIL_CHANGED", createdAt: { gte: recentSince } } }),
    prisma.auditEvent.count({ where: { action: "GUEST_DATA_LINK_SENT", createdAt: { gte: recentSince } } }),
    prisma.auditEvent.count({ where: { action: "GUEST_DATA_REMOVED", createdAt: { gte: recentSince } } }),
  ]);

  return {
    organisationsWithEvents: new Set([...withEvents, ...withSeries].map((row) => row.organisationId)).size,
    activeOrganisations: new Set([...activeEventOrgs, ...activeSeriesOrgs].map((row) => row.organisationId)).size,
    recentEvents,
    activeOrganisers: { week: weekActors.length, month: monthActors.length },
    appUsers: appUsers.length,
    accountLifecycle: { pendingDeletions, deletedRecently, emailChangesRecently },
    guestDataRequests: { linksSent: guestLinksSent, removals: guestRemovals },
    calendarFeeds: { links: calendarFeedLinks, used: calendarFeedsUsed },
    pushDevices: { total: pushDeviceCount, tickets: pushTicketDevices, apps: pushAppDevices },
    pageAnalyticsEnabled: settings?.pageAnalyticsEnabled ?? true,
    bounceMailbox: { enabled: settings?.bounceMailboxEnabled ?? false, recorded: bounceMailboxRecorded },
    features: [...eventRows, ...organisationRows],
  };
}
