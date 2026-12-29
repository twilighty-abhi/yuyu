import "server-only";

import type { AttendanceResponse, EventPermission, MembershipRole, ProposalLevel, RsvpStatus, SpeakerProposalStatus, SubmissionStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import { ACCOUNT_EXPORT_LIMIT } from "@/lib/personalData/exportLoaders";
import { loadPersonalExport } from "@/lib/personalData/run";

export { ACCOUNT_EXPORT_LIMIT };

export const ACCOUNT_EXPORT_FORMAT_VERSION = 1;

type AnswerValue = { valueText: string | null; valueBool: boolean | null; valueNumber: number | null; valueDate: Date | null };

/* ---------- Raw input shapes (exactly what the loader selects) ---------- */

/** A hackathon project (docs/HACKATHON.md). The organisers' disqualification reason is never read. */
type ExportSubmission = {
  title: string;
  summary: string;
  repoUrl: string | null;
  demoUrl: string | null;
  videoUrl: string | null;
  status: SubmissionStatus;
  submittedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

export type AccountExportSource = {
  user: {
    name: string | null;
    email: string | null;
    emailVerified: Date | null;
    createdAt: Date;
    mfaEnabledAt: Date | null;
  };
  signInProviders: Array<{ provider: string }>;
  memberships: Array<{ role: MembershipRole; createdAt: Date; organisation: { name: string; slug: string }; customRole?: { name: string; archivedAt: Date | null } | null }>;
  registrations: Array<{
    /** Used only to tell whether the user leads their team; never exported. */
    id?: string;
    status: RsvpStatus;
    createdAt: Date;
    checkedInAt: Date | null;
    event: { title: string; startDateTime: Date; endDateTime: Date; timezone: string; organisation: { name: string } } | null;
    eventInstance: { startDateTime: Date; endDateTime: Date; series: { title: string; timezone: string; organisation: { name: string } } } | null;
    answers: Array<AnswerValue & { field: { label: string } }>;
    /** TEAM events: the user's team (name and who leads it), and the team's project. */
    team?: { name: string; leaderRsvpId: string | null; submission?: ExportSubmission | null } | null;
    /** A solo registration's own project. */
    submission?: ExportSubmission | null;
    /** The user's own attendance confirmation reply; its token hash is never read. */
    attendanceCheck?: { sentAt: Date; response: AttendanceResponse | null; respondedAt: Date | null; note: string | null } | null;
    /** Per-day check-in events (docs/DAILY_CHECK_IN.md): each day the user was checked in. */
    dayCheckIns?: Array<{ day: Date; checkedInAt: Date }>;
    /** Personal agenda (docs/FEATURES.md, "Personal agenda"): the sessions starred for this registration. Optional for older callers. */
    agendaItems?: Array<{ createdAt: Date; session: { title: string; startDateTime: Date } }>;
    /** Sponsor leads (docs/SPONSOR_PORTAL.md, "Leads"): sponsors this registration chose to share with. Optional for older callers. */
    sponsorLeads?: Array<{ sharesName: boolean; sharesEmail: boolean; consentAt: Date; consentVersion: string; sponsor: { name: string } }>;
  }>;
  feedback: Array<{
    submittedAt: Date;
    certificateToken: string | null;
    form: { event: { title: string; organisation: { name: string } } };
    answers: Array<AnswerValue & { fieldLabel: string }>;
  }>;
  /**
   * Event-group bookings the user made while signed in, or made signed out
   * with the user's verified email as contact (docs/EVENT_GROUPS.md). Optional so
   * older callers keep working. Scan codes, view tokens and the manage token
   * hash are never read.
   */
  passBookings?: Array<{
    contactName: string;
    contactEmail: string;
    createdAt: Date;
    guardianConsentAt: Date | null;
    /** Set when the organiser removed guardian details and answers after the group ended. Optional for older callers. */
    dataRemovedAt?: Date | null;
    eventGroup: { title: string; organisation: { name: string } };
    answers: Array<AnswerValue & { passId: string | null; field: { label: string } }>;
    passes: Array<{
      id: string;
      name: string;
      isMinor: boolean;
      guardianName: string | null;
      guardianPhone: string | null;
      age: number | null;
      rsvps: Array<{ status: RsvpStatus; checkedInAt: Date | null; event: { title: string; startDateTime: Date } | null }>;
    }>;
  }>;
  collaborations: Array<{
    permissions: EventPermission[];
    createdAt: Date;
    event: { title: string; organisation: { name: string } } | null;
    series: { title: string; organisation: { name: string } } | null;
  }>;
  /**
   * Organisations the account follows or asked to follow (docs/FOLLOWERS.md):
   * its own rows and those made with its verified address. Optional so older
   * callers keep working. The confirmation token is never exported.
   */
  organisationFollows?: Array<{
    email: string;
    source: string;
    createdAt: Date;
    confirmedAt: Date | null;
    organisation: { name: string };
  }>;
  /**
   * The account's push notification devices (docs/PUSH_NOTIFICATIONS.md):
   * a description of each browser or app and its choices. Optional so older
   * callers keep working. The endpoint or device token is never exported.
   */
  pushDevices?: Array<{
    label: string | null;
    platform: string;
    createdAt: Date;
    lastSuccessAt: Date | null;
    mutedCategories: string[];
  }>;
  /**
   * Email opt-outs recorded for the account's verified address
   * (docs/EMAIL_PREFERENCES.md), found through its email key. Optional so
   * older callers keep working. The key itself is never exported.
   */
  emailPreferences?: Array<{
    category: string;
    optedOutAt: Date;
    organisation: { name: string };
    event: { title: string } | null;
  }>;
  /**
   * Call-for-speakers proposals (docs/SPEAKER_CALL.md) sent while signed in,
   * or to the account's verified email. Optional so older callers keep
   * working. The manage token hash and reviewers' scores and comments are
   * never read.
   */
  speakerProposals?: Array<{
    title: string;
    abstract: string;
    details: string;
    level: ProposalLevel | null;
    status: SpeakerProposalStatus;
    submitterName: string;
    submitterEmail: string;
    submittedAt: Date | null;
    withdrawnAt: Date | null;
    /** When the decision was emailed and when the speaker answered it (call for speakers, part 3). Optional for older callers. */
    decisionSentAt?: Date | null;
    respondedAt?: Date | null;
    createdAt: Date;
    format: { name: string } | null;
    call: { event: { title: string; organisation: { name: string } } };
    speakers: Array<{ name: string; email: string | null }>;
    answers: Array<AnswerValue & { field: { label: string } }>;
  }>;
  /**
   * Suppressions of the account's verified address (docs/EMAIL_BOUNCES.md):
   * bounces, complaints and manual suppressions. Optional so older callers
   * keep working. The key itself is never exported.
   */
  emailSuppressions?: Array<{
    reason: string;
    createdAt: Date;
    expiresAt: Date | null;
    organisation: { name: string } | null;
  }>;
  /**
   * AI assistants the person connected through OAuth (docs/MCP.md), working
   * or ended. Optional so older callers keep working. Token digests are
   * never read.
   */
  connectedApps?: Array<{
    scopes: string[];
    createdAt: Date;
    lastUsedAt: Date | null;
    revokedAt: Date | null;
    endsAt: Date;
    client: { clientName: string };
    organisation: { name: string };
  }>;
};

/** Whether a booking's contact email is this account's verified email. */
function isOwnContact(user: { email: string | null; emailVerified: Date | null }, contactEmail: string) {
  return Boolean(user.emailVerified && user.email && user.email.trim().toLowerCase() === contactEmail.trim().toLowerCase());
}

function iso(value: Date | null | undefined) {
  return value ? value.toISOString() : null;
}

function answerValue(answer: AnswerValue): string | boolean | number | null {
  if (answer.valueText != null) return answer.valueText;
  if (answer.valueBool != null) return answer.valueBool;
  if (answer.valueNumber != null) return answer.valueNumber;
  if (answer.valueDate != null) return answer.valueDate.toISOString().slice(0, 10);
  return null;
}

/**
 * Shape the export with explicit allow-listed fields only. Never spread a
 * source object: password hashes, MFA seeds, recovery codes, OAuth tokens,
 * session data and ticket/certificate/invite tokens must not reach the file.
 */
export function buildAccountDataExport(source: AccountExportSource, generatedAt: Date = new Date()) {
  const cap = <T,>(list: T[]) => list.slice(0, ACCOUNT_EXPORT_LIMIT);
  return {
    formatVersion: ACCOUNT_EXPORT_FORMAT_VERSION,
    generatedAt: generatedAt.toISOString(),
    profile: {
      name: source.user.name,
      email: source.user.email,
      emailVerified: Boolean(source.user.emailVerified),
      emailVerifiedAt: iso(source.user.emailVerified),
      accountCreatedAt: source.user.createdAt.toISOString(),
      twoFactorAuthenticationEnabled: Boolean(source.user.mfaEnabledAt),
      linkedSignInProviders: [...new Set(source.signInProviders.map((account) => account.provider))].sort(),
    },
    memberships: cap(source.memberships).map((membership) => ({
      organisation: membership.organisation.name,
      organisationSlug: membership.organisation.slug,
      role: membership.role,
      // The custom role the person holds there (docs/PERMISSIONS.md#custom-roles), when active.
      customRole: membership.customRole && !membership.customRole.archivedAt ? membership.customRole.name : null,
      joinedAt: membership.createdAt.toISOString(),
    })),
    registrations: cap(source.registrations).flatMap((rsvp) => {
      const occurrence = rsvp.event
        ? { kind: "event" as const, title: rsvp.event.title, organisation: rsvp.event.organisation.name, start: rsvp.event.startDateTime, end: rsvp.event.endDateTime, timeZone: rsvp.event.timezone }
        : rsvp.eventInstance
          ? { kind: "series_occurrence" as const, title: rsvp.eventInstance.series.title, organisation: rsvp.eventInstance.series.organisation.name, start: rsvp.eventInstance.startDateTime, end: rsvp.eventInstance.endDateTime, timeZone: rsvp.eventInstance.series.timezone }
          : null;
      if (!occurrence) return [];
      return [{
        event: occurrence.title,
        organisation: occurrence.organisation,
        type: occurrence.kind,
        startsAt: occurrence.start.toISOString(),
        endsAt: occurrence.end.toISOString(),
        timeZone: occurrence.timeZone,
        status: rsvp.status,
        registeredAt: rsvp.createdAt.toISOString(),
        checkedInAt: iso(rsvp.checkedInAt),
        ...(rsvp.dayCheckIns?.length ? { dayCheckIns: rsvp.dayCheckIns.map((row) => ({ day: row.day.toISOString().slice(0, 10), checkedInAt: row.checkedInAt.toISOString() })) } : {}),
        ...(rsvp.agendaItems?.length ? { starredSessions: rsvp.agendaItems.map((item) => ({ session: item.session.title, startsAt: item.session.startDateTime.toISOString(), starredAt: item.createdAt.toISOString() })) } : {}),
        ...(rsvp.sponsorLeads?.length
          ? { sharedWithSponsors: rsvp.sponsorLeads.map((lead) => ({ sponsor: lead.sponsor.name, name: lead.sharesName, email: lead.sharesEmail, sharedAt: lead.consentAt.toISOString(), consentVersion: lead.consentVersion })) }
          : {}),
        team: rsvp.team?.name ?? null,
        teamRole: rsvp.team ? (rsvp.id != null && rsvp.team.leaderRsvpId === rsvp.id ? "leader" : "member") : null,
        answers: rsvp.answers.map((answer) => ({ question: answer.field.label, answer: answerValue(answer) })),
        attendanceConfirmation: rsvp.attendanceCheck
          ? {
              askedAt: rsvp.attendanceCheck.sentAt.toISOString(),
              response: rsvp.attendanceCheck.response,
              respondedAt: iso(rsvp.attendanceCheck.respondedAt),
              note: rsvp.attendanceCheck.note || null,
            }
          : null,
      }];
    }),
    submissions: cap(source.registrations).flatMap((rsvp) => {
      const submission = rsvp.team ? rsvp.team.submission : rsvp.submission;
      const event = rsvp.event;
      if (!submission || !event) return [];
      return [{
        event: event.title,
        organisation: event.organisation.name,
        team: rsvp.team?.name ?? null,
        title: submission.title,
        summary: submission.summary,
        repoUrl: submission.repoUrl,
        demoUrl: submission.demoUrl,
        videoUrl: submission.videoUrl,
        status: submission.status,
        submittedAt: iso(submission.submittedAt),
        createdAt: submission.createdAt.toISOString(),
        updatedAt: submission.updatedAt.toISOString(),
      }];
    }),
    feedback: cap(source.feedback).map((response) => ({
      event: response.form.event.title,
      organisation: response.form.event.organisation.name,
      submittedAt: response.submittedAt.toISOString(),
      certificateIssued: Boolean(response.certificateToken),
      answers: response.answers.map((answer) => ({ question: answer.fieldLabel, answer: answerValue(answer) })),
    })),
    eventGroupBookings: cap(source.passBookings ?? []).map((booking) => ({
      group: booking.eventGroup.title,
      organisation: booking.eventGroup.organisation.name,
      contactName: booking.contactName,
      contactEmail: booking.contactEmail,
      bookedAt: booking.createdAt.toISOString(),
      guardianConsentAt: iso(booking.guardianConsentAt),
      // The organiser removed guardian details, minor flags, consent and answers after the group ended.
      personalDetailsRemovedAt: iso(booking.dataRemovedAt ?? null),
      answers: booking.answers.filter((answer) => answer.passId === null).map((answer) => ({ question: answer.field.label, answer: answerValue(answer) })),
      people: booking.passes.map((pass) => ({
        name: pass.name,
        // After removal the flag reads false; null says "no longer known" rather than "not a minor".
        isMinor: booking.dataRemovedAt ? null : pass.isMinor,
        guardianName: pass.guardianName,
        guardianPhone: pass.guardianPhone,
        // A child's age, when the group asked for it (docs/EVENT_GROUPS.md, "Registering children").
        age: pass.age,
        answers: booking.answers.filter((answer) => answer.passId === pass.id).map((answer) => ({ question: answer.field.label, answer: answerValue(answer) })),
          // The events, their statuses and check-ins are managed by the contact
        // through the manage link, so a booking made for someone else's email
        // shows what was submitted, not what that person did afterwards.
        events: isOwnContact(source.user, booking.contactEmail)
          ? pass.rsvps.flatMap((rsvp) => (rsvp.event ? [{ event: rsvp.event.title, startsAt: rsvp.event.startDateTime.toISOString(), status: rsvp.status, checkedInAt: iso(rsvp.checkedInAt) }] : []))
          : [],
      })),
      // False for a booking this account made for another contact email: the
      // per-event state above is then left out.
      contactIsYou: isOwnContact(source.user, booking.contactEmail),
    })),
    eventCollaborations: cap(source.collaborations).flatMap((collaboration) => {
      const target = collaboration.event ?? collaboration.series;
      if (!target) return [];
      return [{
        event: target.title,
        organisation: target.organisation.name,
        type: collaboration.event ? "event" : "series",
        permissions: [...collaboration.permissions],
        addedAt: collaboration.createdAt.toISOString(),
      }];
    }),
    // Organisations followed (docs/FOLLOWERS.md); `confirmedAt` is null while
    // the confirmation email is unanswered.
    organisationFollows: cap(source.organisationFollows ?? []).map((follow) => ({
      organisation: follow.organisation.name,
      email: follow.email,
      source: follow.source,
      requestedAt: follow.createdAt.toISOString(),
      confirmedAt: iso(follow.confirmedAt),
    })),
    // Browsers and apps that get push notifications, and the categories each turned off.
    pushDevices: cap(source.pushDevices ?? []).map((device) => ({
      device: device.label,
      platform: device.platform,
      addedAt: device.createdAt.toISOString(),
      lastDeliveredAt: iso(device.lastSuccessAt),
      turnedOff: [...device.mutedCategories],
    })),
    // Which emails this address stopped: "event_messages" for an event (or
    // every event when `event` is null) and "org_announcements".
    emailPreferences: cap(source.emailPreferences ?? []).map((preference) => ({
      organisation: preference.organisation.name,
      event: preference.event?.title ?? null,
      category: preference.category,
      optedOutAt: preference.optedOutAt.toISOString(),
    })),
    speakerProposals: cap(source.speakerProposals ?? []).map((proposal) => ({
      event: proposal.call.event.title,
      organisation: proposal.call.event.organisation.name,
      title: proposal.title,
      format: proposal.format?.name ?? null,
      level: proposal.level,
      abstract: proposal.abstract,
      notesForReviewers: proposal.details,
      status: proposal.status,
      name: proposal.submitterName,
      email: proposal.submitterEmail,
      coSpeakers: proposal.speakers.map((speaker) => ({ name: speaker.name, email: speaker.email })),
      answers: proposal.answers.map((answer) => ({ question: answer.field.label, answer: answerValue(answer) })),
      submittedAt: iso(proposal.submittedAt),
      withdrawnAt: iso(proposal.withdrawnAt),
      decisionSentAt: iso(proposal.decisionSentAt ?? null),
      respondedAt: iso(proposal.respondedAt ?? null),
      createdAt: proposal.createdAt.toISOString(),
    })),
    // Why Yuyu stopped non-essential email to this address: HARD_BOUNCE,
    // SOFT_BOUNCE (until `until`), COMPLAINT (about `organisation`) or MANUAL.
    emailSuppressions: cap(source.emailSuppressions ?? []).map((suppression) => ({
      reason: suppression.reason,
      organisation: suppression.organisation?.name ?? null,
      since: suppression.createdAt.toISOString(),
      until: suppression.expiresAt?.toISOString() ?? null,
    })),
    // AI assistants connected to an organisation as this person (docs/MCP.md).
    connectedApps: cap(source.connectedApps ?? []).map((connection) => ({
      assistant: connection.client.clientName,
      organisation: connection.organisation.name,
      scopes: connection.scopes,
      connectedAt: connection.createdAt.toISOString(),
      lastUsedAt: iso(connection.lastUsedAt),
      disconnectedAt: iso(connection.revokedAt),
      endsAt: connection.endsAt.toISOString(),
    })),
    truncated: {
      memberships: source.memberships.length > ACCOUNT_EXPORT_LIMIT,
      registrations: source.registrations.length > ACCOUNT_EXPORT_LIMIT,
      feedback: source.feedback.length > ACCOUNT_EXPORT_LIMIT,
      eventCollaborations: source.collaborations.length > ACCOUNT_EXPORT_LIMIT,
      eventGroupBookings: (source.passBookings?.length ?? 0) > ACCOUNT_EXPORT_LIMIT,
      emailPreferences: (source.emailPreferences?.length ?? 0) > ACCOUNT_EXPORT_LIMIT,
      speakerProposals: (source.speakerProposals?.length ?? 0) > ACCOUNT_EXPORT_LIMIT,
      emailSuppressions: (source.emailSuppressions?.length ?? 0) > ACCOUNT_EXPORT_LIMIT,
      organisationFollows: (source.organisationFollows?.length ?? 0) > ACCOUNT_EXPORT_LIMIT,
      connectedApps: (source.connectedApps?.length ?? 0) > ACCOUNT_EXPORT_LIMIT,
      pushDevices: (source.pushDevices?.length ?? 0) > ACCOUNT_EXPORT_LIMIT,
    },
  };
}

export type AccountDataExport = ReturnType<typeof buildAccountDataExport>;

/**
 * Load only the signed-in user's own rows, through the personal data
 * registry (lib/personalData/registry.ts): the owner model of each export
 * section loads it (lib/personalData/exportLoaders.ts). Every query is keyed
 * on `userId` (directly or through the user's own RSVP), except event-group
 * bookings, which also match the user's verified email as the contact of a
 * booking made signed out.
 * Selects are explicit; no secret column is read.
 */
export async function loadAccountExportSource(userId: string): Promise<AccountExportSource | null> {
  return loadPersonalExport(prisma, userId);
}
