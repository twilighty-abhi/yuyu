import "server-only";

import type { AttendanceResponse, EventPermission, MembershipRole, RsvpStatus, SubmissionStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import { emailKey, emailKeysConfigured } from "@/lib/email/emailKey";

/**
 * Per-collection safety cap. A personal export is the user's own data, so the
 * caps are generous; `truncated` tells the reader when one was reached.
 */
export const ACCOUNT_EXPORT_LIMIT = 2000;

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
  memberships: Array<{ role: MembershipRole; createdAt: Date; organisation: { name: string; slug: string } }>;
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
  }>;
  feedback: Array<{
    submittedAt: Date;
    certificateToken: string | null;
    form: { event: { title: string; organisation: { name: string } } };
    answers: Array<AnswerValue & { fieldLabel: string }>;
  }>;
  /**
   * Event-group bookings the user made while signed in, or whose contact
   * email is the user's verified email (docs/EVENT_GROUPS.md). Optional so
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
    // Which emails this address stopped: "event_messages" for an event (or
    // every event when `event` is null) and "org_announcements".
    emailPreferences: cap(source.emailPreferences ?? []).map((preference) => ({
      organisation: preference.organisation.name,
      event: preference.event?.title ?? null,
      category: preference.category,
      optedOutAt: preference.optedOutAt.toISOString(),
    })),
    truncated: {
      memberships: source.memberships.length > ACCOUNT_EXPORT_LIMIT,
      registrations: source.registrations.length > ACCOUNT_EXPORT_LIMIT,
      feedback: source.feedback.length > ACCOUNT_EXPORT_LIMIT,
      eventCollaborations: source.collaborations.length > ACCOUNT_EXPORT_LIMIT,
      eventGroupBookings: (source.passBookings?.length ?? 0) > ACCOUNT_EXPORT_LIMIT,
      emailPreferences: (source.emailPreferences?.length ?? 0) > ACCOUNT_EXPORT_LIMIT,
    },
  };
}

export type AccountDataExport = ReturnType<typeof buildAccountDataExport>;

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

/**
 * Load only the signed-in user's own rows. Every query is keyed on `userId`
 * (directly or through the user's own RSVP), except event-group bookings,
 * which also match the user's verified email as their contact (the contact
 * manages them). Each fetches one row beyond the cap so truncation can be
 * reported. Selects are explicit; no secret column is read.
 */
export async function loadAccountExportSource(userId: string): Promise<AccountExportSource | null> {
  const take = ACCOUNT_EXPORT_LIMIT + 1;
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { name: true, email: true, emailVerified: true, createdAt: true, mfaEnabledAt: true },
  });
  if (!user) return null;
  // Booking contact emails are stored lower-cased (lib/core/groupPasses.ts).
  const contactEmail = user.emailVerified && user.email ? user.email.trim().toLowerCase() : null;
  // Opt-outs are keyed by an HMAC of the address, so only the verified address finds them.
  const preferenceKey = contactEmail && emailKeysConfigured() ? emailKey(contactEmail) : null;
  const [signInProviders, memberships, registrations, feedback, collaborations, passBookings, emailPreferences] = await Promise.all([
    prisma.account.findMany({ where: { userId }, select: { provider: true }, take: 20 }),
    prisma.membership.findMany({
      where: { userId },
      orderBy: { createdAt: "asc" },
      take,
      select: { role: true, createdAt: true, organisation: { select: { name: true, slug: true } } },
    }),
    prisma.rSVP.findMany({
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
        event: { select: { title: true, startDateTime: true, endDateTime: true, timezone: true, organisation: { select: { name: true } } } },
        eventInstance: { select: { startDateTime: true, endDateTime: true, series: { select: { title: true, timezone: true, organisation: { select: { name: true } } } } } },
        answers: { select: { ...answerSelect, field: { select: { label: true } } }, orderBy: { field: { sortOrder: "asc" } }, take: 200 },
      },
    }),
    prisma.eventFeedbackResponse.findMany({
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
    }),
    prisma.eventCollaborator.findMany({
      where: { userId },
      orderBy: { createdAt: "asc" },
      take,
      select: {
        permissions: true,
        createdAt: true,
        event: { select: { title: true, organisation: { select: { name: true } } } },
        series: { select: { title: true, organisation: { select: { name: true } } } },
      },
    }),
    prisma.passBooking.findMany({
      where: contactEmail ? { OR: [{ userId }, { contactEmail }] } : { userId },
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
    }),
    preferenceKey
      ? prisma.emailPreference.findMany({
          where: { emailKey: preferenceKey },
          orderBy: { optedOutAt: "desc" },
          take,
          select: { category: true, optedOutAt: true, organisation: { select: { name: true } }, event: { select: { title: true } } },
        })
      : Promise.resolve([]),
  ]);
  return { user, signInProviders, memberships, registrations, feedback, collaborations, passBookings, emailPreferences };
}
