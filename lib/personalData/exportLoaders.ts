import "server-only";

import type { AccountExportSource } from "@/lib/accountDataExport";
import type { ExportContext, PersonalDataClient } from "@/lib/personalData/types";
import { emailKey, emailKeysConfigured, normaliseEmailAddress } from "@/lib/email/emailKey";

/**
 * Personal export loaders, one per export section, registered on the model
 * that owns the section (lib/personalData/registry.ts). Every query is keyed
 * on the user (directly or through the user's own RSVP), except event-group
 * bookings, which also match the user's verified email as their contact (the
 * contact manages them). Each fetches one row beyond the cap so truncation
 * can be reported. Selects are explicit; no secret column is read.
 */

/**
 * Per-collection safety cap. A personal export is the user's own data, so the
 * caps are generous; `truncated` tells the reader when one was reached.
 */
export const ACCOUNT_EXPORT_LIMIT = 2000;

const take = ACCOUNT_EXPORT_LIMIT + 1;

const answerSelect = { valueText: true, valueBool: true, valueNumber: true, valueDate: true } as const;

// Explicit project fields only; `disqualifiedReason` is organiser-only and never read.
const submissionSelect = {
  title: true,
  summary: true,
  repoUrl: true,
  demoUrl: true,
  videoUrl: true,
  status: true,
  submittedAt: true,
  createdAt: true,
  updatedAt: true,
} as const;

/** The profile row. Loaded first: no row means no account, and the other sections need its email. */
export async function loadProfile(client: PersonalDataClient, userId: string): Promise<AccountExportSource["user"] | null> {
  return client.user.findUnique({
    where: { id: userId },
    select: { name: true, email: true, emailVerified: true, createdAt: true, mfaEnabledAt: true },
  });
}

/** Linked sign-in providers: the provider name only, never an OAuth token. */
export async function loadSignInProviders(client: PersonalDataClient, { userId }: ExportContext): Promise<AccountExportSource["signInProviders"]> {
  return client.account.findMany({ where: { userId }, select: { provider: true }, take: 20 });
}

export async function loadMemberships(client: PersonalDataClient, { userId }: ExportContext): Promise<AccountExportSource["memberships"]> {
  return client.membership.findMany({
    where: { userId },
    orderBy: { createdAt: "asc" },
    take,
    select: { role: true, createdAt: true, organisation: { select: { name: true, slug: true } }, customRole: { select: { name: true, archivedAt: true } } },
  });
}

export async function loadRegistrations(client: PersonalDataClient, { userId }: ExportContext): Promise<AccountExportSource["registrations"]> {
  return client.rSVP.findMany({
    where: { userId },
    orderBy: { createdAt: "desc" },
    take,
    select: {
      id: true,
      status: true,
      createdAt: true,
      checkedInAt: true,
      // Team name, leader, and the team's project only; join and management tokens are never read.
      team: { select: { name: true, leaderRsvpId: true, submission: { select: submissionSelect } } },
      submission: { select: submissionSelect },
      // The reply, its time and note; the check's token hash is never read.
      attendanceCheck: { select: { sentAt: true, response: true, respondedAt: true, note: true } },
      dayCheckIns: { select: { day: true, checkedInAt: true }, orderBy: { day: "asc" }, take: 31 },
      // Personal agenda: the starred sessions' titles and planned starts only.
      agendaItems: { select: { createdAt: true, session: { select: { title: true, startDateTime: true } } }, orderBy: { session: { startDateTime: "asc" } }, take: 1000 },
      // Sponsor leads: which sponsor, which fields and when; never the sponsor's booth code.
      sponsorLeads: { select: { sharesName: true, sharesEmail: true, consentAt: true, consentVersion: true, sponsor: { select: { name: true } } }, orderBy: { consentAt: "asc" }, take: 500 },
      event: { select: { title: true, startDateTime: true, endDateTime: true, timezone: true, organisation: { select: { name: true } } } },
      eventInstance: { select: { startDateTime: true, endDateTime: true, series: { select: { title: true, timezone: true, organisation: { select: { name: true } } } } } },
      answers: { select: { ...answerSelect, field: { select: { label: true } } }, orderBy: { field: { sortOrder: "asc" } }, take: 200 },
    },
  });
}

export async function loadFeedback(client: PersonalDataClient, { userId }: ExportContext): Promise<AccountExportSource["feedback"]> {
  return client.eventFeedbackResponse.findMany({
    where: { rsvp: { is: { userId } } },
    orderBy: { submittedAt: "desc" },
    take,
    select: {
      submittedAt: true,
      // Read only to report whether a certificate exists; the value is never exported.
      certificateToken: true,
      form: { select: { event: { select: { title: true, organisation: { select: { name: true } } } } } },
      answers: { select: { ...answerSelect, fieldLabel: true }, orderBy: { createdAt: "asc" }, take: 200 },
    },
  });
}

export async function loadCollaborations(client: PersonalDataClient, { userId }: ExportContext): Promise<AccountExportSource["collaborations"]> {
  return client.eventCollaborator.findMany({
    where: { userId },
    orderBy: { createdAt: "asc" },
    take,
    select: {
      permissions: true,
      createdAt: true,
      event: { select: { title: true, organisation: { select: { name: true } } } },
      series: { select: { title: true, organisation: { select: { name: true } } } },
    },
  });
}

/**
 * Bookings the account made, and bookings made signed out whose contact is
 * the account's verified email. A booking another account made belongs to
 * that account (its passes may be someone else's children), even when it
 * names this address as the contact. Scan codes, view tokens and the manage
 * token hash are never read.
 */
export async function loadPassBookings(client: PersonalDataClient, { userId, user }: ExportContext): Promise<NonNullable<AccountExportSource["passBookings"]>> {
  // Booking contact emails are stored lower-cased (lib/core/groupPasses.ts).
  const contactEmail = user.emailVerified && user.email ? user.email.trim().toLowerCase() : null;
  return client.passBooking.findMany({
    where: contactEmail ? { OR: [{ userId }, { userId: null, contactEmail }] } : { userId },
    orderBy: { createdAt: "desc" },
    take,
    select: {
      contactName: true,
      contactEmail: true,
      createdAt: true,
      guardianConsentAt: true,
      dataRemovedAt: true,
      eventGroup: { select: { title: true, organisation: { select: { name: true } } } },
      answers: { select: { ...answerSelect, passId: true, field: { select: { label: true } } }, orderBy: { field: { sortOrder: "asc" } }, take: 2000 },
      passes: {
        orderBy: { sortOrder: "asc" },
        take: 50,
        select: {
          id: true,
          name: true,
          isMinor: true,
          guardianName: true,
          guardianPhone: true,
          age: true,
          rsvps: { select: { status: true, checkedInAt: true, event: { select: { title: true, startDateTime: true } } }, take: 500 },
        },
      },
    },
  });
}

/**
 * Email opt-outs of the account's verified address (docs/EMAIL_PREFERENCES.md),
 * found through its email key: an unverified address may be someone else's,
 * so it finds nothing. The key itself is never read into the export.
 */
export async function loadEmailPreferences(client: PersonalDataClient, { user }: ExportContext): Promise<NonNullable<AccountExportSource["emailPreferences"]>> {
  const verified = user.emailVerified && user.email ? user.email.trim().toLowerCase() : null;
  if (!verified || !emailKeysConfigured()) return [];
  return client.emailPreference.findMany({
    where: { emailKey: emailKey(verified) },
    orderBy: { optedOutAt: "desc" },
    take,
    select: { category: true, optedOutAt: true, organisation: { select: { name: true } }, event: { select: { title: true } } },
  });
}

/**
 * Call-for-speakers proposals (docs/SPEAKER_CALL.md) sent while signed in,
 * or sent signed out to the account's verified email (an unverified address
 * may be someone else's; another account's proposal is that account's).
 * Never the manage token digest, and never reviews.
 */
export async function loadSpeakerProposals(client: PersonalDataClient, { userId, user }: ExportContext): Promise<NonNullable<AccountExportSource["speakerProposals"]>> {
  // Proposal emails are stored lower-cased (lib/speakerCall.ts).
  const verified = user.emailVerified && user.email ? user.email.trim().toLowerCase() : null;
  return client.speakerProposal.findMany({
    where: verified ? { OR: [{ userId }, { userId: null, submitterEmail: verified }] } : { userId },
    orderBy: { createdAt: "desc" },
    take,
    select: {
      title: true,
      abstract: true,
      details: true,
      level: true,
      status: true,
      submitterName: true,
      submitterEmail: true,
      submittedAt: true,
      withdrawnAt: true,
      decisionSentAt: true,
      respondedAt: true,
      createdAt: true,
      format: { select: { name: true } },
      call: { select: { event: { select: { title: true, organisation: { select: { name: true } } } } } },
      speakers: { orderBy: { sortOrder: "asc" }, select: { name: true, email: true }, take: 10 },
      answers: { select: { ...answerSelect, field: { select: { label: true } } }, orderBy: { field: { sortOrder: "asc" } }, take: 200 },
    },
  });
}

/**
 * Suppressions of the account's verified address (docs/EMAIL_BOUNCES.md):
 * why Yuyu stopped sending it non-essential email, found through its email
 * key like the opt-outs above. Never the key or a bounce message (none is
 * stored).
 */
export async function loadEmailSuppressions(client: PersonalDataClient, { user }: ExportContext): Promise<NonNullable<AccountExportSource["emailSuppressions"]>> {
  const verified = user.emailVerified && user.email ? user.email.trim().toLowerCase() : null;
  if (!verified || !emailKeysConfigured()) return [];
  return client.emailSuppression.findMany({
    where: { emailKey: emailKey(verified) },
    orderBy: { createdAt: "desc" },
    take,
    select: { reason: true, createdAt: true, expiresAt: true, organisation: { select: { name: true } } },
  });
}

/**
 * Organisations the account follows (docs/FOLLOWERS.md): rows tied to the
 * account, and rows made with its verified address (an unverified address
 * may be someone else's, so it matches only rows tied to the account).
 */
export async function loadOrganisationFollows(client: PersonalDataClient, { userId, user }: ExportContext): Promise<NonNullable<AccountExportSource["organisationFollows"]>> {
  const verified = user.emailVerified && user.email ? normaliseEmailAddress(user.email) : null;
  return client.organisationFollower.findMany({
    where: verified ? { OR: [{ userId }, { email: verified }] } : { userId },
    orderBy: { createdAt: "desc" },
    take,
    select: { email: true, source: true, createdAt: true, confirmedAt: true, organisation: { select: { name: true } } },
  });
}

/** AI assistants connected as the person (docs/MCP.md); never a token digest. */
export async function loadConnectedApps(client: PersonalDataClient, { userId }: ExportContext): Promise<NonNullable<AccountExportSource["connectedApps"]>> {
  return client.mcpOAuthGrant.findMany({
    where: { userId },
    orderBy: { createdAt: "desc" },
    take,
    select: { scopes: true, createdAt: true, lastUsedAt: true, revokedAt: true, endsAt: true, client: { select: { clientName: true } }, organisation: { select: { name: true } } },
  });
}

/** The account's push devices (docs/PUSH_NOTIFICATIONS.md): descriptions and choices, never the endpoint. */
export async function loadPushDevices(client: PersonalDataClient, { userId }: ExportContext): Promise<NonNullable<AccountExportSource["pushDevices"]>> {
  return client.pushSubscription.findMany({
    where: { userId },
    orderBy: { createdAt: "desc" },
    take,
    select: { label: true, platform: true, createdAt: true, lastSuccessAt: true, mutedCategories: true },
  });
}

/** Every section of the personal export source; `satisfies` keeps it equal to the type's keys. */
export const ACCOUNT_EXPORT_SECTIONS = {
  user: true,
  signInProviders: true,
  memberships: true,
  registrations: true,
  feedback: true,
  passBookings: true,
  collaborations: true,
  emailPreferences: true,
  speakerProposals: true,
  emailSuppressions: true,
  organisationFollows: true,
  connectedApps: true,
  pushDevices: true,
} as const satisfies Record<keyof AccountExportSource, true>;
