import "server-only";

import { EventStatus, OutboxStatus, Prisma, RsvpStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import { sendApprovalNotification, sendAttendanceCheckEmail, sendEmailTemplateTest, sendCollaboratorInvitation, sendEventBroadcast, sendEventInvitation, sendGroupBookingEmail, sendProposalReceivedEmail, sendResultsPublishedEmail, sendRSVPConfirmation, sendSubmissionLinkEmail, sendSubmissionReceivedEmail, sendTeamCreatedEmail, sendTeamMemberAddedEmail } from "@/lib/email";
import { hashSubmissionLinkToken, isSubmissionTokenShape, resultsPath, submissionLinkPath } from "@/lib/submissionToken";
import { deliverFeedbackCertificateMail, FEEDBACK_CERTIFICATE_OUTBOX_KIND } from "@/lib/feedbackCertificateMail";
import { SPONSOR_PORTAL_INVITE_KIND, SPONSOR_PORTAL_OUTBOX_KINDS, deliverSponsorPortalMessage, isSponsorPortalOutboxKind } from "@/lib/sponsorPortalOutbox";
import { SPEAKER_PORTAL_INVITE_KIND, SPEAKER_PORTAL_OUTBOX_KINDS, deliverSpeakerPortalMessage, isSpeakerPortalOutboxKind } from "@/lib/speakerPortalOutbox";
import { hashTeamManageToken, isTeamTokenShape, teamJoinPath, teamManagePath } from "@/lib/teamToken";
import { hashPassManageToken, isPassTokenShape, passManagePath, passPrintPath, passViewPath, pendingPassManageIdentifier } from "@/lib/passTokens";
import { formatDayTime } from "@/lib/format/datetime";
import { attendancePath, hashAttendanceToken, isAttendanceTokenShape } from "@/lib/attendanceToken";
import { attendanceCheckOpen } from "@/lib/attendanceCheck";
import { broadcastHtmlToText, formatBroadcastEventDate, renderBroadcastHtml, renderBroadcastTemplate, sampleBroadcastVariables } from "@/lib/broadcastTemplate";
import { broadcastBrandFor, broadcastBrandSelect, broadcastEventUrl, broadcastFeedbackUrl, broadcastPassUrl, broadcastScheduleUrl, broadcastTicketUrl, broadcastTrackedEventUrl, broadcastTrackedScheduleUrl, rsvpMatchesBroadcastAudience } from "@/lib/eventBroadcast";
import { isBroadcastDesign } from "@/lib/email/broadcastDesigns";
import { sendPasswordResetEmail } from "@/lib/email/passwordReset";
import { getInstanceBranding } from "@/lib/instanceBrandingSettings";
import { sendEmailVerificationEmail } from "@/lib/email/emailVerification";
import { sendRegistrationSignInEmail } from "@/lib/email/registrationSignIn";
import { isMfaLockoutSurface, sendMfaLockoutNoticeEmail, type MfaLockoutSurface } from "@/lib/email/securityNotice";
import { describeOperationalError } from "@/lib/redactSensitiveText";
import { logOpsError, reportOpsAlert } from "@/lib/opsAlerts";
import { isSmtpConnectionError, isSmtpErrorBeforeMessage } from "@/lib/email/sendRate";
import { sqlUtcTimestamp } from "@/lib/sqlTimestamp";
import { accountMailGoesFirst, markEmailClassServed, markOrganisationsServed } from "@/lib/deliveryTurn";
import { queueRegistrationApprovedPush } from "@/lib/push/notify";
import { deliveryPreference } from "@/lib/email/preferences";
import { isAnonymisedEmail } from "@/lib/personalData/placeholder";
import { ACCOUNT_DELETION_SCHEDULED_KIND, ACCOUNT_LIFECYCLE_CAPABILITY_KINDS, ACCOUNT_LIFECYCLE_OUTBOX_KINDS, deliverAccountLifecycleMessage, EMAIL_CHANGE_VERIFICATION_KIND, GUEST_DATA_LINK_KIND } from "@/lib/accountLifecycleMail";
import { hashProposalManageToken, isProposalTokenShape, proposalManagePath } from "@/lib/speakerCallTokens";
import { speakerCallPath } from "@/lib/speakerCall";
import { classifySmtpRejection, HARD_BOUNCE_LAST_ERROR_PREFIX, hardBounceLastError } from "@/lib/email/bounceClassification";
import { emailKey, emailKeysConfigured } from "@/lib/email/emailKey";
import { recordHardBounce, recordSoftBounce } from "@/lib/core/emailSuppressions";
import { recordSentForBounceMailbox } from "@/lib/core/bounceMailboxReports";
import { getBounceEnvelopeAddress } from "@/lib/email/bounceMailboxSettings";
import { isVerpOutboxId } from "@/lib/email/verp";
import { claimFeedbackReceipt } from "@/lib/core/emailProviderEvents";
import { outboxMessageIdHeader, setCurrentMessageReference, setReferenceProviders, withMessageReferences } from "@/lib/email/messageReference";
import { enabledEmailEventProviders } from "@/lib/email/providerWebhookSettings";
import { addDeliveryCounts, checkEmailRateAlerts, createDeliveryTally } from "@/lib/email/deliveryStats";
import { announcementStillDeliverable, followConfirmPath, hashFollowToken, isFollowTokenShape } from "@/lib/followers/rules";
import { sendFollowerConfirmEmail, sendFollowerNewEventEmail } from "@/lib/email/followers";
import { asRetentionNoticePayload, RETENTION_NOTICE_OUTBOX_KIND, sendRetentionNoticeEmail, type RetentionNoticePayload } from "@/lib/email/retentionNotice";
import { isRetentionNoticeCurrent, markRetentionNoticeDelivered } from "@/lib/retention/notices";
import { CREW_SHIFT_CHANGE_KIND, CREW_SHIFT_OUTBOX_KINDS, CREW_SHIFT_SCHEDULE_KIND, deliverCrewShiftEmail } from "@/lib/crewShiftEmails";
import { calendarUid } from "@/lib/calendarInvite";
import { deliverProposalDecision, isProposalDecisionKind, proposalDecisionHasCapability } from "@/lib/proposalDecisionMail";
import { DECISION_OUTBOX_KIND_LIST } from "@/lib/proposalDecisions";

type OutboxClient = Prisma.TransactionClient | typeof prisma;

type RsvpConfirmationPayload = {
  to: string;
  eventTitle: string;
  status: RsvpStatus;
  checkInToken: string;
  /** Set for registrations on a TEAM event that belong to a team. */
  teamName?: string;
  /**
   * A guest's own sign-up on a public form (no account, not added by an
   * organiser). Delivered after the organisation's other transactional mail,
   * since nobody proved they own the address (dueMessages).
   */
  guestInitiated?: boolean;
  /**
   * Ticket tokens of the children a parent registered in the same form
   * (docs/FEATURES.md, "Registering children"): one email lists every
   * ticket. Each is re-read at send time. A worker of the previous release
   * ignores the field and sends the parent's ticket only.
   */
  children?: string[];
  /**
   * The address was already registered, so the children in this request
   * were not added (the guest form answers every address the same way; the
   * email says what happened). Count only, never names.
   */
  childrenNotAdded?: number;
};

type RsvpStatusPayload = {
  to: string;
  eventTitle: string;
  approved: boolean;
  checkInToken?: string;
  recipientName?: string;
  /** Team status changes email each member, naming the team. */
  teamName?: string;
  /**
   * The registration and its event. Not read at delivery; anonymising the
   * registration deletes the email by them (lib/personalData/anonymise.ts),
   * as a team decline carries no ticket token.
   */
  rsvpId?: string;
  eventId?: string;
  /**
   * The rest of a family (a parent and their children, lib/familyUnits.ts)
   * that changed status together: their ticket tokens, re-read at send time.
   * One email per family; a previous-release worker ignores the field.
   */
  children?: string[];
};

/**
 * Team page link for a (new) team leader. Carries the raw management token,
 * which exists nowhere else; the message is dropped if the team was deleted
 * or the token rotated before delivery. Team name and join link are read at
 * send time.
 */
/**
 * An event-group booking email (docs/EVENT_GROUPS.md): every pass with its
 * own link and the booking's manage link. The raw manage token is a
 * capability; delivery re-reads the booking and drops the message if the
 * token has been replaced since (a later "lost pass" request).
 * - "booked": the confirmation after registering.
 * - "existing": someone registered again with this email; send the manage link.
 * - "lost": a lost-pass request.
 */
export type GroupBookingPayload = {
  to: string;
  bookingId: string;
  manageToken: string;
  reason: "booked" | "existing" | "lost";
};

export type TeamCreatedPayload = {
  to: string;
  teamId: string;
  manageToken: string;
  /** "created": a new team; "leader": leadership passed to this member. */
  reason?: "created" | "leader" | "reset";
};

/** A member the leader added: their own ticket link, resolved at send time from the token. */
export type TeamMemberAddedPayload = {
  to: string;
  checkInToken: string;
  addedByName?: string;
};

/**
 * Hackathon submission confirmation to the person who submitted. Event and
 * project titles are read at send time; the message is dropped when the
 * submission is gone or no longer SUBMITTED.
 */
export type SubmissionReceivedPayload = { to: string; submissionId: string; recipientName?: string };

/**
 * The receipt for a call-for-speakers proposal (docs/SPEAKER_CALL.md), sent
 * to the address on the proposal. A proposal sent by email carries its raw
 * manage token (a capability that exists nowhere else); the message is
 * dropped when the proposal is gone, withdrawn, or its link was replaced.
 * A signed-in speaker's receipt links to the call page instead.
 */
export type ProposalReceivedPayload = { to: string; proposalId: string; manageToken?: string };

/**
 * A solo registrant's `/submit/{token}` link, sent only to the RSVP's own
 * address. Carries the raw token (a capability), which exists nowhere else;
 * dropped when the link was regenerated or the registration removed.
 */
export type SubmissionLinkPayload = { to: string; rsvpId: string; token: string };

/** Results announcement per confirmed entrant member; dropped if results were unpublished before delivery. */
export type ResultsPublishedPayload = { to: string; eventId: string; recipientName?: string };

/**
 * "Are you still coming?" for one CONFIRMED registration (docs/FEATURES.md).
 * Queued only by an organiser's explicit send or reminder, never by the
 * worker. Carries the raw `/attend/{token}` token (a capability), which
 * exists nowhere else; dropped when the token was rotated, the guest already
 * replied or is no longer confirmed, and expired once the event starts.
 */
export type AttendanceCheckPayload = { to: string; rsvpId: string; token: string; reminder?: boolean };

type PasswordResetPayload = {
  to: string;
  resetUrl: string;
  expiresAt: string;
};

type EventInvitePayload = {
  to: string;
  eventTitle: string;
  organisationName: string;
  orgSlug: string;
  eventSlug: string;
  /** The invited event's id; absent from invitations queued before email preferences, which are found by slugs. */
  eventId?: string;
  expiresAt?: string;
};

type EmailVerificationPayload = {
  to: string;
  verificationUrl: string;
  expiresAt: string;
};
type CollaboratorInvitePayload = { to: string; eventTitle: string; inviteUrl: string; expiresAt?: string };

/**
 * The signed-out registration form was used with an address that belongs to
 * an account (lib/rsvpCore.ts): "sign in to register". No capability.
 */
export type RegistrationSignInPayload = { to: string; eventTitle: string; eventPath: string };

/** Per-recipient broadcast row. The template and ticket link are resolved at send time, so the queue never stores capabilities. */
type EventBroadcastPayload = { to: string; broadcastId: string; rsvpId: string };

type EventBroadcastTestPayload = { to: string; eventId: string; subject: string; body: string; design?: string; recipientName?: string };

/*
 * Every enqueue helper records the organisation the message is about
 * (OutboxMessage.organisationId), looked up from the payload's registration,
 * team, booking, submission or event with the caller's client, so it sees rows
 * created in the same transaction. Delivery takes turns between owners and,
 * for one owner, between that owner's organisations (dueMessages). Account
 * mail (reset, verification, collaborator invites) has no organisation;
 * neither has a decline notice, which carries no reference.
 */

type OrganisationRow = { event: { organisationId: string } | null; eventInstance: { series: { organisationId: string } } | null } | null;
const rsvpOrganisationSelect = { event: { select: { organisationId: true } }, eventInstance: { select: { series: { select: { organisationId: true } } } } } as const;

function organisationOf(row: OrganisationRow) {
  return row?.event?.organisationId ?? row?.eventInstance?.series.organisationId ?? null;
}

async function organisationForTicket(client: OutboxClient, checkInToken: string | undefined) {
  if (!checkInToken) return null;
  return organisationOf(await client.rSVP.findUnique({ where: { checkInToken }, select: rsvpOrganisationSelect }));
}

async function organisationForRsvp(client: OutboxClient, rsvpId: string) {
  return organisationOf(await client.rSVP.findUnique({ where: { id: rsvpId }, select: rsvpOrganisationSelect }));
}

async function organisationForEvent(client: OutboxClient, eventId: string) {
  return (await client.event.findUnique({ where: { id: eventId }, select: { organisationId: true } }))?.organisationId ?? null;
}

/**
 * Guests' own sign-ups (RSVP.guestSelfSignUp) on one event or occurrence
 * whose confirmation is sent straight away in an hour. Past it, confirmations
 * are spread out at that hourly pace (the n-th sign-up over the line waits
 * n/300 of an hour), never later than GUEST_CONFIRMATION_LATEST_BEFORE_START
 * before the event starts. Guests get their ticket only by email, so the
 * form says the email may take a while (docs/SECURITY.md). So one event
 * flooded with anonymous registrations cannot fill the shared queue, and
 * organiser adds, imports, pass and crew registrations never count.
 */
export const GUEST_CONFIRMATIONS_PER_EVENT_PER_HOUR = 300;
export const GUEST_CONFIRMATION_LATEST_BEFORE_START_MS = 30 * 60_000;
const HOUR_MS = 60 * 60_000;

/**
 * Whether a guest's own sign-up to this event or occurrence, made now, would
 * have its ticket email spread out by more than a minute. The same answer
 * for every address (a new registration, one already registered, one that
 * belongs to an account), so it reveals nothing about the address; the form
 * uses it to say the ticket email may take a while.
 */
export async function guestTicketEmailDelayed(client: OutboxClient, target: { eventId: string } | { eventInstanceId: string }, now = new Date()) {
  const recent = await client.rSVP.count({ where: { ...target, guestSelfSignUp: true, createdAt: { gte: new Date(now.getTime() - HOUR_MS) } } });
  const over = recent + 1 - GUEST_CONFIRMATIONS_PER_EVENT_PER_HOUR;
  return over > 0 && (over / GUEST_CONFIRMATIONS_PER_EVENT_PER_HOUR) * HOUR_MS > 60_000;
}

/** When a guest's own sign-up confirmation becomes due; counted from the registrations themselves, so it needs no Redis. */
async function guestConfirmationAvailableAt(client: OutboxClient, checkInToken: string, now = new Date()) {
  const rsvp = await client.rSVP.findUnique({
    where: { checkInToken },
    select: { eventId: true, eventInstanceId: true, event: { select: { startDateTime: true } }, eventInstance: { select: { startDateTime: true } } },
  });
  const target = rsvp?.eventId ? { eventId: rsvp.eventId } : rsvp?.eventInstanceId ? { eventInstanceId: rsvp.eventInstanceId } : null;
  if (!rsvp || !target) return now;
  const recent = await client.rSVP.count({ where: { ...target, guestSelfSignUp: true, createdAt: { gte: new Date(now.getTime() - HOUR_MS) } } });
  const over = recent - GUEST_CONFIRMATIONS_PER_EVENT_PER_HOUR;
  if (over <= 0) return now;
  let at = now.getTime() + Math.ceil((over / GUEST_CONFIRMATIONS_PER_EVENT_PER_HOUR) * HOUR_MS);
  const start = rsvp.event?.startDateTime ?? rsvp.eventInstance?.startDateTime;
  if (start) at = Math.min(at, Math.max(now.getTime(), start.getTime() - GUEST_CONFIRMATION_LATEST_BEFORE_START_MS));
  // Repeats within five minutes collapse into one alert (lib/opsAlerts.ts).
  reportOpsAlert({
    level: "warning",
    source: "email",
    title: `Guest confirmation emails spread out: more than ${GUEST_CONFIRMATIONS_PER_EVENT_PER_HOUR} guest sign-ups to one event in an hour`,
    context: { event: rsvp.eventId ?? rsvp.eventInstanceId },
  });
  return new Date(at);
}

export async function enqueueEventBroadcastRecipients(client: OutboxClient, recipients: EventBroadcastPayload[]) {
  if (recipients.length === 0) return { count: 0 };
  // One broadcast per call: every recipient belongs to the same event.
  const broadcast = await client.eventBroadcast.findUnique({ where: { id: recipients[0]!.broadcastId }, select: { event: { select: { organisationId: true } } } });
  const organisationId = broadcast?.event.organisationId ?? null;
  return client.outboxMessage.createMany({
    data: recipients.map((payload) => ({ kind: "event-broadcast", payload: payload as Prisma.InputJsonValue, organisationId })),
  });
}

/**
 * An organiser's test of an email template (docs/EMAIL_TEMPLATES.md): the
 * message rendered with sample values when it was asked for, sent only to the
 * organiser's own verified address. Sample values carry no capability.
 */
export type EmailTemplateTestPayload = { to: string; subject: string; html: string; text: string };

export async function enqueueEmailTemplateTest(client: OutboxClient, organisationId: string, payload: EmailTemplateTestPayload) {
  return client.outboxMessage.create({ data: { kind: "email-template-test", payload: payload as Prisma.InputJsonValue, organisationId } });
}

export async function enqueueEventBroadcastTest(client: OutboxClient, payload: EventBroadcastTestPayload) {
  return client.outboxMessage.create({ data: { kind: "event-broadcast-test", payload: payload as Prisma.InputJsonValue, organisationId: await organisationForEvent(client, payload.eventId) } });
}

export async function enqueueCollaboratorInvite(client: OutboxClient, payload: CollaboratorInvitePayload) { return client.outboxMessage.create({ data: { kind: "collaborator-invite", payload: payload as Prisma.InputJsonValue } }); }

export async function enqueueRsvpConfirmation(
  client: OutboxClient,
  payload: RsvpConfirmationPayload,
) {
  const availableAt = payload.guestInitiated ? await guestConfirmationAvailableAt(client, payload.checkInToken) : undefined;
  return client.outboxMessage.create({
    data: {
      kind: "rsvp-confirmation",
      payload: payload as Prisma.InputJsonValue,
      organisationId: await organisationForTicket(client, payload.checkInToken),
      ...(availableAt ? { availableAt } : {}),
    },
  });
}

export async function enqueueRegistrationSignIn(client: OutboxClient, payload: RegistrationSignInPayload) {
  // The event page path starts with the organisation's slug.
  const slug = decodeURIComponent(payload.eventPath.split("/")[1] ?? "");
  const organisation = slug ? await client.organisation.findUnique({ where: { slug }, select: { id: true } }) : null;
  return client.outboxMessage.create({ data: { kind: "registration-sign-in", payload: payload as Prisma.InputJsonValue, organisationId: organisation?.id ?? null } });
}

export async function enqueueRsvpStatusNotification(
  client: OutboxClient,
  payload: RsvpStatusPayload,
) {
  const message = await client.outboxMessage.create({
    data: {
      kind: "rsvp-status",
      payload: payload as Prisma.InputJsonValue,
      organisationId: payload.checkInToken ? await organisationForTicket(client, payload.checkInToken) : payload.rsvpId ? await organisationForRsvp(client, payload.rsvpId) : null,
    },
  });
  // "You're in" on the guest's push devices too (docs/PUSH_NOTIFICATIONS.md),
  // in the same transaction, wherever a registration is approved or comes off
  // the waitlist. Nothing is queued while web push is off.
  if (payload.approved && payload.checkInToken) await queueRegistrationApprovedPush(client, payload.checkInToken);
  return message;
}

export async function enqueueGroupBooking(client: OutboxClient, payload: GroupBookingPayload) {
  const booking = await client.passBooking.findUnique({ where: { id: payload.bookingId }, select: { eventGroup: { select: { organisationId: true } } } });
  return client.outboxMessage.create({ data: { kind: "group-booking", payload: payload as Prisma.InputJsonValue, organisationId: booking?.eventGroup.organisationId ?? null } });
}

async function organisationForTeam(client: OutboxClient, teamId: string) {
  return (await client.team.findUnique({ where: { id: teamId }, select: { event: { select: { organisationId: true } } } }))?.event.organisationId ?? null;
}

export async function enqueueTeamCreated(client: OutboxClient, payload: TeamCreatedPayload) {
  return client.outboxMessage.create({ data: { kind: "team-created", payload: payload as Prisma.InputJsonValue, organisationId: await organisationForTeam(client, payload.teamId) } });
}

export async function enqueueTeamMemberAdded(client: OutboxClient, payload: TeamMemberAddedPayload) {
  return client.outboxMessage.create({ data: { kind: "team-member-added", payload: payload as Prisma.InputJsonValue, organisationId: await organisationForTicket(client, payload.checkInToken) } });
}

export async function enqueueSubmissionReceived(client: OutboxClient, payload: SubmissionReceivedPayload) {
  const submission = await client.submission.findUnique({ where: { id: payload.submissionId }, select: { event: { select: { organisationId: true } } } });
  return client.outboxMessage.create({ data: { kind: "submission-received", payload: payload as Prisma.InputJsonValue, organisationId: submission?.event.organisationId ?? null } });
}

export async function enqueueProposalReceived(client: OutboxClient, payload: ProposalReceivedPayload) {
  const proposal = await client.speakerProposal.findUnique({ where: { id: payload.proposalId }, select: { call: { select: { event: { select: { organisationId: true } } } } } });
  return client.outboxMessage.create({ data: { kind: "proposal-received", payload: payload as Prisma.InputJsonValue, organisationId: proposal?.call.event.organisationId ?? null } });
}

export async function enqueueSubmissionLink(client: OutboxClient, payload: SubmissionLinkPayload) {
  return client.outboxMessage.create({ data: { kind: "submission-link", payload: payload as Prisma.InputJsonValue, organisationId: await organisationForRsvp(client, payload.rsvpId) } });
}

export async function enqueueResultsPublished(client: OutboxClient, payloads: ResultsPublishedPayload[]) {
  if (payloads.length === 0) return { count: 0 };
  const organisations = new Map<string, string | null>();
  for (const eventId of new Set(payloads.map((payload) => payload.eventId))) organisations.set(eventId, await organisationForEvent(client, eventId));
  return client.outboxMessage.createMany({
    data: payloads.map((payload) => ({ kind: "results-published", payload: payload as Prisma.InputJsonValue, organisationId: organisations.get(payload.eventId) ?? null })),
  });
}

export async function enqueueAttendanceChecks(client: OutboxClient, payloads: AttendanceCheckPayload[]) {
  if (payloads.length === 0) return { count: 0 };
  const rsvps = await client.rSVP.findMany({ where: { id: { in: payloads.map((payload) => payload.rsvpId) } }, select: { id: true, ...rsvpOrganisationSelect } });
  const organisations = new Map(rsvps.map((rsvp) => [rsvp.id, organisationOf(rsvp)]));
  return client.outboxMessage.createMany({
    data: payloads.map((payload) => ({ kind: "attendance-check", payload: payload as Prisma.InputJsonValue, organisationId: organisations.get(payload.rsvpId) ?? null })),
  });
}

export async function enqueuePasswordReset(
  client: OutboxClient,
  payload: PasswordResetPayload,
) {
  return client.outboxMessage.create({
    data: {
      kind: "password-reset",
      payload: payload as Prisma.InputJsonValue,
    },
  });
}

export async function enqueueEventInvite(
  client: OutboxClient,
  payload: EventInvitePayload,
) {
  const organisation = await client.organisation.findUnique({ where: { slug: payload.orgSlug }, select: { id: true } });
  return client.outboxMessage.create({
    data: {
      kind: "event-invite",
      payload: payload as Prisma.InputJsonValue,
      organisationId: organisation?.id ?? null,
    },
  });
}

export async function enqueueEmailVerification(
  client: OutboxClient,
  payload: EmailVerificationPayload,
) {
  return client.outboxMessage.create({
    data: { kind: "email-verification", payload: payload as Prisma.InputJsonValue },
  });
}

/** Tells an account owner that second-factor code entry was paused (lib/mfaLockout.ts). No link or code. */
export async function enqueueMfaLockoutNotice(client: OutboxClient, payload: { to: string; surface: MfaLockoutSurface }) {
  return client.outboxMessage.create({ data: { kind: "mfa-lockout-notice", payload: payload as Prisma.InputJsonValue } });
}

/**
 * Follow an organisation (docs/FOLLOWERS.md). `follower-confirm` carries the
 * raw confirmation token (a capability, deleted after delivery); delivery
 * drops it when the link was replaced, used or expired since.
 * `follower-new-event` carries only the address and the event: the event's
 * details, and whether the person still follows, are read at send time.
 */
export type FollowerConfirmPayload = { to: string; token: string; organisationId: string };
export type FollowerNewEventPayload = { to: string; eventId: string };

export async function enqueueFollowerConfirm(client: OutboxClient, payload: FollowerConfirmPayload) {
  return client.outboxMessage.create({ data: { kind: "follower-confirm", payload: payload as Prisma.InputJsonValue, organisationId: payload.organisationId } });
}

const FOLLOWER_ENQUEUE_CHUNK = 1000;

export async function enqueueFollowerNewEvent(client: OutboxClient, organisationId: string, payloads: FollowerNewEventPayload[]) {
  let count = 0;
  for (let index = 0; index < payloads.length; index += FOLLOWER_ENQUEUE_CHUNK) {
    const chunk = payloads.slice(index, index + FOLLOWER_ENQUEUE_CHUNK);
    count += (await client.outboxMessage.createMany({
      data: chunk.map((payload) => ({ kind: "follower-new-event", payload: payload as Prisma.InputJsonValue, organisationId })),
    })).count;
  }
  return { count };
}

function asFollowerConfirmPayload(value: Prisma.JsonValue): FollowerConfirmPayload | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const p = value as Record<string, unknown>;
  return isEmail(p.to) && isFollowTokenShape(p.token) && isBoundedString(p.organisationId, 64) ? (p as FollowerConfirmPayload) : null;
}

function asFollowerNewEventPayload(value: Prisma.JsonValue): FollowerNewEventPayload | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const p = value as Record<string, unknown>;
  return isEmail(p.to) && isBoundedString(p.eventId, 64) ? (p as FollowerNewEventPayload) : null;
}

/**
 * Tells an organisation owner that a retention policy will remove guests'
 * personal details from some events in 14 days (lib/retention/job.ts). Event
 * titles and dates only; delivery checks the person is still an owner.
 */
export async function enqueueRetentionNotice(client: OutboxClient, payload: RetentionNoticePayload) {
  return client.outboxMessage.create({
    data: { kind: RETENTION_NOTICE_OUTBOX_KIND, payload: payload as Prisma.InputJsonValue, organisationId: payload.organisationId },
  });
}

function isBoundedString(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}

function isEmail(value: unknown): value is string {
  return isBoundedString(value, 320) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function isIsoDate(value: unknown): value is string {
  return isBoundedString(value, 64) && !Number.isNaN(Date.parse(value));
}

function isSafeMessageUrl(value: unknown): value is string {
  if (!isBoundedString(value, 2048)) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || (process.env.NODE_ENV !== "production" && url.protocol === "http:");
  } catch {
    return false;
  }
}

function isExpired(expiresAt: string | undefined, now = new Date()) {
  return expiresAt !== undefined && new Date(expiresAt) <= now;
}

function containsCapability(kind: string, payload: Prisma.JsonValue) {
  if (ACCOUNT_LIFECYCLE_CAPABILITY_KINDS.includes(kind)) return true;
  if (["rsvp-confirmation", "password-reset", "email-verification", "collaborator-invite", "team-created", "team-member-added", "submission-link", "attendance-check", "group-booking", SPONSOR_PORTAL_INVITE_KIND, SPEAKER_PORTAL_INVITE_KIND, "follower-confirm"].includes(kind)) return true;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  const fields = payload as Record<string, unknown>;
  if (kind === "rsvp-status") return typeof fields.checkInToken === "string";
  // A receipt for a proposal sent by email carries the raw manage link.
  if (kind === "proposal-received") return typeof fields.manageToken === "string";
  // An acceptance for a proposal sent by email carries its response link.
  if (isProposalDecisionKind(kind)) return proposalDecisionHasCapability(kind, payload);
  return false;
}

function messageId(id: string) {
  return outboxMessageIdHeader(id);
}

function retryDelayMs(kind: string, attempts: number) {
  const exponentialDelay = 2 ** attempts * 60_000;
  // Verification and reset capabilities expire after one hour. Retrying them
  // on the normal 32/60-minute cadence can leave most of the configured
  // attempts unusable, so keep their retries within the capability lifetime.
  const maximumDelay = kind === "password-reset" || kind === "email-verification" || kind === EMAIL_CHANGE_VERIFICATION_KIND || kind === GUEST_DATA_LINK_KIND
    ? 8 * 60_000
    : 60 * 60_000;
  return Math.min(maximumDelay, exponentialDelay);
}

class PermanentOutboxError extends Error {
  override name = "PermanentOutboxError";
}

function asRsvpConfirmationPayload(value: Prisma.JsonValue): RsvpConfirmationPayload | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const payload = value as Record<string, unknown>;
  if (
    !isEmail(payload.to) ||
    !isBoundedString(payload.eventTitle, 200) ||
    !isBoundedString(payload.checkInToken, 128) ||
    !Object.values(RsvpStatus).includes(payload.status as RsvpStatus) ||
    (payload.teamName !== undefined && !isBoundedString(payload.teamName, 200)) ||
    (payload.guestInitiated !== undefined && typeof payload.guestInitiated !== "boolean") ||
    (payload.children !== undefined && (!Array.isArray(payload.children) || payload.children.length > 10 || !payload.children.every((token) => isBoundedString(token, 128)))) ||
    (payload.childrenNotAdded !== undefined && (typeof payload.childrenNotAdded !== "number" || !Number.isInteger(payload.childrenNotAdded) || payload.childrenNotAdded < 1 || payload.childrenNotAdded > 10))
  ) {
    return null;
  }
  return payload as RsvpConfirmationPayload;
}

export function asRegistrationSignInPayload(value: Prisma.JsonValue): RegistrationSignInPayload | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const payload = value as Record<string, unknown>;
  if (!isEmail(payload.to) || !isBoundedString(payload.eventTitle, 200) || !isBoundedString(payload.eventPath, 400) || !payload.eventPath.startsWith("/") || payload.eventPath.startsWith("//")) return null;
  return payload as RegistrationSignInPayload;
}

export function asGroupBookingPayload(value: Prisma.JsonValue): GroupBookingPayload | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const payload = value as Record<string, unknown>;
  if (
    !isEmail(payload.to) ||
    !isBoundedString(payload.bookingId, 64) ||
    !isPassTokenShape(payload.manageToken) ||
    (payload.reason !== "booked" && payload.reason !== "existing" && payload.reason !== "lost")
  ) return null;
  return payload as GroupBookingPayload;
}

export function asTeamCreatedPayload(value: Prisma.JsonValue): TeamCreatedPayload | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const payload = value as Record<string, unknown>;
  if (
    !isEmail(payload.to) ||
    !isBoundedString(payload.teamId, 64) ||
    !isTeamTokenShape(payload.manageToken) ||
    (payload.reason !== undefined && payload.reason !== "created" && payload.reason !== "leader" && payload.reason !== "reset")
  ) return null;
  return payload as TeamCreatedPayload;
}

export function asTeamMemberAddedPayload(value: Prisma.JsonValue): TeamMemberAddedPayload | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const payload = value as Record<string, unknown>;
  if (
    !isEmail(payload.to) ||
    !isBoundedString(payload.checkInToken, 128) ||
    (payload.addedByName !== undefined && !isBoundedString(payload.addedByName, 200))
  ) return null;
  return payload as TeamMemberAddedPayload;
}

export function asSubmissionReceivedPayload(value: Prisma.JsonValue): SubmissionReceivedPayload | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const payload = value as Record<string, unknown>;
  if (
    !isEmail(payload.to) ||
    !isBoundedString(payload.submissionId, 64) ||
    (payload.recipientName !== undefined && !isBoundedString(payload.recipientName, 200))
  ) return null;
  return payload as SubmissionReceivedPayload;
}

export function asProposalReceivedPayload(value: Prisma.JsonValue): ProposalReceivedPayload | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const payload = value as Record<string, unknown>;
  if (
    !isEmail(payload.to) ||
    !isBoundedString(payload.proposalId, 64) ||
    (payload.manageToken !== undefined && !isProposalTokenShape(payload.manageToken))
  ) return null;
  return payload as ProposalReceivedPayload;
}

export function asSubmissionLinkPayload(value: Prisma.JsonValue): SubmissionLinkPayload | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const payload = value as Record<string, unknown>;
  if (!isEmail(payload.to) || !isBoundedString(payload.rsvpId, 64) || !isSubmissionTokenShape(payload.token)) return null;
  return payload as SubmissionLinkPayload;
}

export function asAttendanceCheckPayload(value: Prisma.JsonValue): AttendanceCheckPayload | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const payload = value as Record<string, unknown>;
  if (
    !isEmail(payload.to) ||
    !isBoundedString(payload.rsvpId, 64) ||
    !isAttendanceTokenShape(payload.token) ||
    (payload.reminder !== undefined && typeof payload.reminder !== "boolean")
  ) return null;
  return payload as AttendanceCheckPayload;
}

export function asResultsPublishedPayload(value: Prisma.JsonValue): ResultsPublishedPayload | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const payload = value as Record<string, unknown>;
  if (
    !isEmail(payload.to) ||
    !isBoundedString(payload.eventId, 64) ||
    (payload.recipientName !== undefined && !isBoundedString(payload.recipientName, 200))
  ) return null;
  return payload as ResultsPublishedPayload;
}

function asRsvpStatusPayload(value: Prisma.JsonValue): RsvpStatusPayload | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const payload = value as Record<string, unknown>;
  if (
    !isEmail(payload.to) ||
    !isBoundedString(payload.eventTitle, 200) ||
    typeof payload.approved !== "boolean" ||
    (payload.approved && !isBoundedString(payload.checkInToken, 128)) ||
    (payload.checkInToken !== undefined && !isBoundedString(payload.checkInToken, 128)) ||
    (payload.recipientName !== undefined && !isBoundedString(payload.recipientName, 200)) ||
    (payload.teamName !== undefined && !isBoundedString(payload.teamName, 200)) ||
    (payload.rsvpId !== undefined && !isBoundedString(payload.rsvpId, 64)) ||
    (payload.eventId !== undefined && !isBoundedString(payload.eventId, 64)) ||
    (payload.children !== undefined && (!Array.isArray(payload.children) || payload.children.length > 20 || !payload.children.every((token) => isBoundedString(token, 128))))
  ) return null;
  return payload as RsvpStatusPayload;
}

/** Every address a registration currently reaches: its account, guest address, crew entry or booking contact. */
const rsvpAddressSelect = {
  guestEmail: true,
  crewMember: { select: { email: true } },
  pass: { select: { booking: { select: { contactEmail: true } } } },
} as const;

type RsvpAddresses = {
  guestEmail: string | null;
  user?: { email: string | null } | null;
  crewMember?: { email: string } | null;
  pass?: { booking: { contactEmail: string } } | null;
};

/**
 * Whether a queued message's recipient is still an address of the
 * registration. Mail drains slowly (20 a minute by default), so an organiser
 * may correct a mistyped address before a queued ticket or broadcast goes
 * out; the old address must then receive nothing (docs/SECURITY.md).
 */
function stillAddressedTo(rsvp: RsvpAddresses, to: string) {
  const recipient = to.trim().toLowerCase();
  // An anonymised registration keeps a placeholder address; it is nobody's.
  if (isAnonymisedEmail(recipient)) return false;
  return [rsvp.user?.email, rsvp.guestEmail, rsvp.crewMember?.email, rsvp.pass?.booking.contactEmail]
    .some((address) => typeof address === "string" && address.trim().toLowerCase() === recipient);
}

async function getCurrentRsvp(checkInToken: string) {
  return prisma.rSVP.findUnique({
    where: { checkInToken },
    select: {
      status: true,
      isCrew: true,
      sponsor: { select: { name: true } },
      speakerId: true,
      guestName: true,
      id: true,
      attendeeKey: true,
      guardianName: true,
      guardianRsvpId: true,
      ...rsvpAddressSelect,
      user: { select: { name: true, email: true } },
      event: { select: { id: true, startDateTime: true, endDateTime: true, timezone: true, location: true, calendarSequence: true } },
      eventInstance: { select: { id: true, startDateTime: true, endDateTime: true, series: { select: { timezone: true } } } },
    },
  });
}

/**
 * The attached invite uses the same UID (and, for an event, SEQUENCE) as the
 * feeds and downloads, so a guest who also subscribes, or gets the
 * confirmation again, sees one entry that updates (docs/FEATURES.md,
 * "Calendar feeds").
 */
function calendarEvent(rsvp: Awaited<ReturnType<typeof getCurrentRsvp>>) {
  if (rsvp?.event) {
    const { id, calendarSequence, ...times } = rsvp.event;
    return { ...times, uid: calendarUid("event", id), sequence: calendarSequence };
  }
  if (rsvp?.eventInstance) {
    return {
      startDateTime: rsvp.eventInstance.startDateTime,
      endDateTime: rsvp.eventInstance.endDateTime,
      timezone: rsvp.eventInstance.series.timezone,
      uid: calendarUid("instance", rsvp.eventInstance.id),
    };
  }
  return undefined;
}

function attendeeName(rsvp: Awaited<ReturnType<typeof getCurrentRsvp>>) {
  return rsvp?.user?.name?.trim() || rsvp?.guestName?.trim() || undefined;
}

/** Whom the email greets: a child's ticket goes to their parent's mailbox, so it greets the parent. */
function greetingName(rsvp: Awaited<ReturnType<typeof getCurrentRsvp>>) {
  if (typeof rsvp?.attendeeKey === "string" && rsvp.attendeeKey.startsWith("child:") && rsvp.guardianName) return rsvp.guardianName;
  return attendeeName(rsvp);
}

/** Whether two registrations are one single-event family (a parent and the children pointing at it). */
function sameFamily(a: { id: string; guardianRsvpId: string | null }, b: { id: string; guardianRsvpId: string | null }) {
  return b.guardianRsvpId === a.id || a.guardianRsvpId === b.id || (a.guardianRsvpId != null && a.guardianRsvpId === b.guardianRsvpId);
}

/**
 * The other members of a family listed in one email, as they are now: a
 * member removed, no longer in this family or this mailbox, or no longer
 * matching `keep` since the email was queued is left out (never a dead or
 * redirected link). A child is recognised by its parent link, so it stays
 * listed when its address changed with the parent's.
 */
async function familyTickets(tokens: readonly string[] | undefined, to: string, keep: (status: RsvpStatus) => boolean, primary: { id: string; guardianRsvpId: string | null } | null) {
  const members: Array<{ name: string; status: RsvpStatus; checkInToken: string }> = [];
  for (const token of tokens ?? []) {
    const member = await getCurrentRsvp(token);
    if (!member || !keep(member.status)) continue;
    if (stillAddressedTo(member, to) || (primary && sameFamily(primary, member))) members.push({ name: attendeeName(member) ?? "Your child", status: member.status, checkInToken: token });
  }
  return members;
}

function asPasswordResetPayload(value: Prisma.JsonValue): PasswordResetPayload | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const payload = value as Record<string, unknown>;
  if (
    !isEmail(payload.to) ||
    !isSafeMessageUrl(payload.resetUrl) ||
    !isIsoDate(payload.expiresAt)
  ) return null;
  return payload as PasswordResetPayload;
}

function asEventInvitePayload(value: Prisma.JsonValue): EventInvitePayload | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const payload = value as Record<string, unknown>;
  if (
    !isEmail(payload.to) ||
    !isBoundedString(payload.eventTitle, 200) ||
    !isBoundedString(payload.organisationName, 120) ||
    !isBoundedString(payload.orgSlug, 64) ||
    !isBoundedString(payload.eventSlug, 64) ||
    (payload.eventId !== undefined && !isBoundedString(payload.eventId, 128)) ||
    (payload.expiresAt !== undefined && !isIsoDate(payload.expiresAt))
  ) return null;
  return payload as EventInvitePayload;
}

/**
 * The event an invitation is about. By id when the payload has one (within the
 * message's organisation when it has one); otherwise by the slugs it was queued
 * with. Null when it no longer exists (or was renamed, for older payloads).
 */
async function findInvitedEvent(payload: EventInvitePayload, organisationId: string | null) {
  const select = { id: true, slug: true, organisationId: true, organisation: { select: { slug: true } } } as const;
  if (payload.eventId) {
    return prisma.event.findFirst({ where: { id: payload.eventId, ...(organisationId ? { organisationId } : {}) }, select });
  }
  return prisma.event.findFirst({ where: { slug: payload.eventSlug, organisation: { slug: payload.orgSlug } }, select });
}

function asEmailVerificationPayload(value: Prisma.JsonValue): EmailVerificationPayload | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const payload = value as Record<string, unknown>;
  if (!isEmail(payload.to) || !isSafeMessageUrl(payload.verificationUrl) || !isIsoDate(payload.expiresAt)) return null;
  return payload as EmailVerificationPayload;
}
function asEventBroadcastPayload(value: Prisma.JsonValue): EventBroadcastPayload | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const payload = value as Record<string, unknown>;
  if (!isEmail(payload.to) || !isBoundedString(payload.broadcastId, 64) || !isBoundedString(payload.rsvpId, 64)) return null;
  return payload as EventBroadcastPayload;
}

function asEventBroadcastTestPayload(value: Prisma.JsonValue): EventBroadcastTestPayload | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const payload = value as Record<string, unknown>;
  if (
    !isEmail(payload.to) ||
    !isBoundedString(payload.eventId, 64) ||
    !isBoundedString(payload.subject, 150) ||
    !isBoundedString(payload.body, 20000) ||
    (payload.recipientName !== undefined && !isBoundedString(payload.recipientName, 200)) ||
    (payload.design !== undefined && !isBroadcastDesign(payload.design))
  ) return null;
  return payload as EventBroadcastTestPayload;
}

function asEmailTemplateTestPayload(value: Prisma.JsonValue): EmailTemplateTestPayload | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const payload = value as Record<string, unknown>;
  if (!isEmail(payload.to) || !isBoundedString(payload.subject, 260) || !isBoundedString(payload.html, 400_000) || !isBoundedString(payload.text, 400_000)) return null;
  return payload as EmailTemplateTestPayload;
}

const broadcastEventSelect = {
  title: true,
  slug: true,
  startDateTime: true,
  timezone: true,
  location: true,
  isOnline: true,
  ...broadcastBrandSelect,
  organisation: { select: { name: true, slug: true, logoUrl: true } },
} as const;

type BroadcastEvent = {
  title: string;
  slug: string;
  startDateTime: Date;
  timezone: string;
  location: string;
  isOnline: boolean;
  organisation: { name: string; slug: string; logoUrl: string | null };
};

/**
 * A recipient's placeholder values. A sent broadcast passes its id: the event
 * page and programme links (and the event-page fallback of `{{ticketLink}}`)
 * then carry its campaign tags (lib/broadcastLinks.ts). The ticket, pass and
 * feedback links never do.
 */
function broadcastVariablesFor(event: BroadcastEvent, recipient: { name?: string | null; ticketUrl?: string | null; feedbackTicketToken?: string | null }, broadcastId?: string) {
  const eventUrl = broadcastId
    ? broadcastTrackedEventUrl(event.organisation.slug, event.slug, broadcastId)
    : broadcastEventUrl(event.organisation.slug, event.slug);
  return {
    name: recipient.name,
    event: event.title,
    eventDate: formatBroadcastEventDate(event.startDateTime, event.timezone),
    location: event.isOnline ? "Online" : (event.location.trim() || "the venue"),
    eventUrl,
    ticketLink: recipient.ticketUrl ?? eventUrl,
    // A confirmed guest's own feedback link carries their ticket token (already
    // in this email as the ticket link): it opens invite-only feedback and
    // issues the certificate without asking for an address.
    feedbackUrl: recipient.feedbackTicketToken
      ? `${broadcastFeedbackUrl(event.organisation.slug, event.slug)}?t=${encodeURIComponent(recipient.feedbackTicketToken)}`
      : broadcastFeedbackUrl(event.organisation.slug, event.slug),
    scheduleUrl: broadcastId
      ? broadcastTrackedScheduleUrl(event.organisation.slug, event.slug, broadcastId)
      : broadcastScheduleUrl(event.organisation.slug, event.slug),
    organisation: event.organisation.name,
  };
}

function asCollaboratorInvitePayload(value: Prisma.JsonValue): CollaboratorInvitePayload | null { if (!value || typeof value !== "object" || Array.isArray(value)) return null; const p = value as Record<string, unknown>; return isEmail(p.to) && isBoundedString(p.eventTitle, 200) && isSafeMessageUrl(p.inviteUrl) && (p.expiresAt === undefined || isIsoDate(p.expiresAt)) ? p as CollaboratorInvitePayload : null; }

/**
 * Which of a broadcast's delivery counts a finished message adds to
 * (EventBroadcast.deliveredCount, failedCount, skippedCount, bouncedCount).
 */
type BroadcastTally = "delivered" | "failed" | "skipped" | "bounced";

const BROADCAST_TALLY: Record<BroadcastTally, (id: string) => Prisma.EventBroadcastUpdateManyArgs> = {
  // Null counts mark a broadcast sent before delivery was counted: left alone.
  delivered: (id) => ({ where: { id, deliveredCount: { not: null } }, data: { deliveredCount: { increment: 1 } } }),
  failed: (id) => ({ where: { id, failedCount: { not: null } }, data: { failedCount: { increment: 1 } } }),
  skipped: (id) => ({ where: { id, skippedCount: { not: null } }, data: { skippedCount: { increment: 1 } } }),
  // A hard bounce (docs/EMAIL_BOUNCES.md), counted only beside tracked counts.
  bounced: (id) => ({ where: { id, deliveredCount: { not: null } }, data: { bouncedCount: { increment: 1 } } }),
};

/**
 * Finishes one claimed message: marks it sent or failed, or deletes it.
 * `finish` must match the claim (status PROCESSING and this worker's
 * `lockedAt`), so across retries, replicas and stale-claim recovery only one
 * finish per message ever changes a row. For a broadcast recipient
 * (`broadcastId` set) the broadcast's count goes up by one in the same
 * transaction, and only when that change happened: a worker whose claim was
 * taken over, or a transaction that rolls back, counts nothing. A message that
 * goes back to the queue for a retry is not finished and counts nothing.
 */
async function finishMessage(broadcastId: string | null, tally: BroadcastTally, finish: (client: OutboxClient) => Promise<{ count: number }>): Promise<{ count: number }> {
  if (!broadcastId) return finish(prisma);
  return prisma.$transaction(async (tx) => {
    const done = await finish(tx);
    if (done.count === 1) await tx.eventBroadcast.updateMany(BROADCAST_TALLY[tally](broadcastId));
    return done;
  });
}

/** The `to` address of a queued message's payload, when it has one. */
function recipientOf(payload: Prisma.JsonValue): unknown {
  return payload && typeof payload === "object" && !Array.isArray(payload) ? payload.to : undefined;
}

/** The broadcast a queued message belongs to, if it is a broadcast recipient's message with a valid payload. */
function broadcastIdOf(message: { kind: string; payload: Prisma.JsonValue }): string | null {
  return message.kind === "event-broadcast" ? (asEventBroadcastPayload(message.payload)?.broadcastId ?? null) : null;
}

/**
 * Requeues permanently failed messages created since `since` for immediate
 * delivery (the super-admin "Retry failed email" action) and, in the same
 * statement, takes each requeued broadcast recipient back out of its
 * broadcast's failed count, so the retry's outcome is counted once rather than
 * on top of the earlier failure. Returns how many messages were requeued.
 * Hard bounces (docs/EMAIL_BOUNCES.md) stay failed: the mailbox does not
 * exist, so a retry would only bounce again, and they count as bounced, not
 * failed, on their broadcast.
 */
export async function requeueFailedOutboxMessages(since: Date): Promise<number> {
  const rows = await prisma.$queryRaw<{ count: number }[]>`
    WITH "requeued" AS (
      UPDATE "OutboxMessage"
      SET "status" = 'PENDING', "availableAt" = ${sqlUtcTimestamp(new Date())}, "attempts" = 0, "lockedAt" = NULL, "lastError" = NULL
      WHERE "status" = 'FAILED' AND "createdAt" >= ${sqlUtcTimestamp(since)}
        AND ("lastError" IS NULL OR "lastError" NOT LIKE ${`${HARD_BOUNCE_LAST_ERROR_PREFIX} (%`})
      RETURNING "kind", "payload"
    ), "perBroadcast" AS (
      SELECT "payload"->>'broadcastId' AS "id", count(*)::int AS "n"
      FROM "requeued"
      WHERE "kind" = 'event-broadcast' AND jsonb_typeof("payload"->'broadcastId') = 'string'
      GROUP BY 1
    ), "reversed" AS (
      UPDATE "EventBroadcast" AS b
      SET "failedCount" = GREATEST(b."failedCount" - p."n", 0)
      FROM "perBroadcast" AS p
      WHERE b."id" = p."id" AND b."failedCount" IS NOT NULL
      RETURNING 1
    )
    SELECT count(*)::int AS "count" FROM "requeued"`;
  return rows[0]?.count ?? 0;
}

/**
 * Kinds an organiser sends to a whole audience at once (thousands of rows in
 * one click). They wait behind every other kind, so a large send never delays
 * a password reset, verification, ticket, or team email queued after it.
 */
export const BULK_OUTBOX_KINDS: readonly string[] = ["event-broadcast", "attendance-check", "results-published", "event-invite", CREW_SHIFT_SCHEDULE_KIND, "follower-new-event"];

/**
 * Kinds that let someone into their account or a dashboard: password reset,
 * email verification, collaborator invitations, a new address's confirmation
 * link, the Keep my account link of a pending deletion and the one-hour link
 * a guest asks for at /my-data (lib/accountLifecycleMail.ts).
 * They are their own class in dueMessages: sent ahead of other mail, at
 * least every second send while other mail waits, so a burst of sign-up
 * confirmations (a full venue registering at once) can never hold back
 * someone trying to sign in. Reset and verification links also expire
 * within the hour.
 */
export const ACCOUNT_OUTBOX_KINDS: readonly string[] = ["password-reset", "email-verification", "collaborator-invite", EMAIL_CHANGE_VERIFICATION_KIND, ACCOUNT_DELETION_SCHEDULED_KIND, GUEST_DATA_LINK_KIND];

/**
 * Puts one batch together from the two classes of due mail, each already in
 * its own order. While both wait they alternate, so account mail takes at
 * most half of any run of sends (rounded up when it starts) and so does
 * everything else; once one class runs out the other uses the rest.
 */
export function shareOutboxBatch<T>(account: readonly T[], tenant: readonly T[], take: number, accountFirst: boolean): T[] {
  const batch: T[] = [];
  let a = 0;
  let t = 0;
  let accountNext = accountFirst;
  while (batch.length < take && (a < account.length || t < tenant.length)) {
    const fromAccount = a < account.length && (accountNext || t >= tenant.length);
    batch.push(fromAccount ? account[a++]! : tenant[t++]!);
    accountNext = !fromAccount;
  }
  return batch;
}

/**
 * Due messages (docs/DECISIONS.md, 2026-12-28 and 2027-01-03).
 *
 * Two classes. Account access kinds, oldest first, and everything else in
 * the order below. If only one class is waiting it uses the whole batch.
 * While both wait they alternate (shareOutboxBatch), account mail first
 * unless account mail was the class that used a send last (accountMailGoesFirst), so
 * a password reset still leaves with the next send or the one after, and a
 * burst of account mail can never hold back tickets, or the other way round.
 *
 * Everything else takes turns between owners. Organisations whose first
 * owner (the earliest OWNER membership) is the same account share one turn,
 * so creating more organisations never earns a larger share of the send
 * rate. Rows without an organisation form one group, and rows of
 * organisations that no longer have an owner (deleted ones) another. Inside
 * an owner's turn that owner's organisations take turns in the same way:
 * each organisation's first message, then each one's second, the organisation
 * served least recently first. Within one organisation the tiers still hold:
 * transactional kinds (tickets, bookings, team and submission emails), then
 * guests' own sign-up confirmations, "sign in to register" notices and
 * certificate links (sent because someone typed an address on a public form),
 * then bulk kinds. Within a turn, owners served least recently go first
 * (the latest DeliveryTurn time of any organisation whose first owner the
 * account is, with or without mail due now). So one
 * owner's backlog, such as a flood of anonymous sign-ups to public events or
 * a large broadcast, only delays that owner's own mail.
 */
async function dueMessages(take: number) {
  const now = new Date();
  const account = await prisma.outboxMessage.findMany({
    where: { status: OutboxStatus.PENDING, availableAt: { lte: now }, kind: { in: [...ACCOUNT_OUTBOX_KINDS] } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take,
  });
  const tier = Prisma.sql`CASE
    WHEN "kind" IN (${Prisma.join([...BULK_OUTBOX_KINDS])}) THEN 3
    WHEN "kind" = 'rsvp-confirmation' AND ("payload"->>'guestInitiated') = 'true' THEN 2
    WHEN "kind" = 'registration-sign-in' THEN 2
    WHEN "kind" = 'feedback-certificate' THEN 2
    WHEN "kind" = 'follower-confirm' THEN 2
    ELSE 1 END`;
  // "place": the message's position in its own organisation. "turn": its
  // position in its owner's group, the owner's organisations alternating by
  // place. Both the organisation and the owner served least recently go
  // first (DeliveryTurn, lib/deliveryTurn.ts), so with more of either than
  // one batch holds every one is still reached within a few batches. The
  // owner lookups run once per organisation and once per owner with due
  // mail, never per message. A message's turn is never smaller than its
  // place, and a batch never reaches past turn `take`, so only each
  // organisation's first `take` messages are ranked the second time.
  const turns = await prisma.$queryRaw<{ id: string }[]>`
    WITH "due" AS (
      SELECT m."id", m."createdAt", m."organisationId", ${tier} AS "tier", t."lastServedAt",
        ROW_NUMBER() OVER (PARTITION BY m."organisationId" ORDER BY ${tier}, m."createdAt", m."id") AS "place"
      FROM "OutboxMessage" AS m
      LEFT JOIN "DeliveryTurn" AS t ON t."queue" = 'email' AND t."organisationId" = COALESCE(m."organisationId", '')
      WHERE m."status" = 'PENDING' AND m."availableAt" <= ${sqlUtcTimestamp(now)}
        AND m."kind" NOT IN (${Prisma.join([...ACCOUNT_OUTBOX_KINDS])})
    ), "dueOrganisation" AS (
      SELECT o."organisationId", (
        SELECT ms."userId" FROM "Membership" AS ms
        WHERE ms."organisationId" = o."organisationId" AND ms."role" = 'OWNER'
        ORDER BY ms."createdAt", ms."id" LIMIT 1
      ) AS "ownerId"
      FROM (SELECT DISTINCT "organisationId" FROM "due" WHERE "organisationId" IS NOT NULL) AS o
    ), "dueOwner" AS (
      SELECT o."ownerId", (
        SELECT MAX(t."lastServedAt") FROM "Membership" AS ms
        JOIN "DeliveryTurn" AS t ON t."queue" = 'email' AND t."organisationId" = ms."organisationId"
        WHERE ms."userId" = o."ownerId" AND ms."role" = 'OWNER'
          AND NOT EXISTS (
            SELECT 1 FROM "Membership" AS e
            WHERE e."organisationId" = ms."organisationId" AND e."role" = 'OWNER'
              AND (e."createdAt", e."id") < (ms."createdAt", ms."id")
          )
      ) AS "servedAt"
      FROM (SELECT DISTINCT "ownerId" FROM "dueOrganisation" WHERE "ownerId" IS NOT NULL) AS o
    ), "shared" AS (
      SELECT d."id", d."createdAt", d."tier", d."lastServedAt", d."place", w."servedAt" AS "ownerServedAt",
        CASE WHEN d."organisationId" IS NULL THEN '' WHEN o."ownerId" IS NULL THEN '-' ELSE 'u:' || o."ownerId" END AS "sharer"
      FROM "due" AS d
      LEFT JOIN "dueOrganisation" AS o ON o."organisationId" = d."organisationId"
      LEFT JOIN "dueOwner" AS w ON w."ownerId" = o."ownerId"
      WHERE d."place" <= ${take}
    ), "ranked" AS (
      SELECT "id", "createdAt", "tier",
        COALESCE("ownerServedAt", MAX("lastServedAt") OVER (PARTITION BY "sharer")) AS "servedAt",
        ROW_NUMBER() OVER (PARTITION BY "sharer" ORDER BY "place", "tier", "lastServedAt" ASC NULLS FIRST, "createdAt", "id") AS "turn"
      FROM "shared"
    )
    SELECT "id" FROM "ranked"
    ORDER BY "turn", "tier", "servedAt" ASC NULLS FIRST, "createdAt", "id"
    LIMIT ${take}`;
  if (turns.length === 0) return account;
  const rows = await prisma.outboxMessage.findMany({ where: { id: { in: turns.map((row) => row.id) } } });
  const byId = new Map(rows.map((row) => [row.id, row]));
  const tenant = turns.flatMap((row) => byId.get(row.id) ?? []);
  if (account.length === 0) return tenant;
  return shareOutboxBatch(account, tenant, take, await accountMailGoesFirst());
}

/**
 * Kinds added after the 1.0 release (teams, judging, attendance confirmation,
 * event-group bookings, the guest form's "sign in to register" notice).
 * While two releases overlap (a rolling update, or an image rollback), the
 * older worker can claim one of these, does not know its kind, and marks it
 * FAILED with `PermanentOutboxError` after its first attempt, so the email
 * would never be sent. This release returns such rows to the queue once:
 * the requeue changes `lastError`, and a second failure leaves `attempts` at
 * 2, so a genuinely undeliverable message is never retried in a loop.
 * Never list "event-broadcast" here: it is a 1.0 kind (older releases send
 * it), and this requeue does not take a failure back out of a broadcast's
 * failed count the way requeueFailedOutboxMessages does.
 */
export const OUTBOX_KINDS_ADDED_AFTER_1_0: readonly string[] = ["team-created", "team-member-added", "submission-received", "submission-link", "results-published", "attendance-check", "group-booking", "mfa-lockout-notice", "registration-sign-in", FEEDBACK_CERTIFICATE_OUTBOX_KIND, "email-template-test"];
/**
 * Kinds added after the 1.1 release (roadmap 2027, docs/ROADMAP_2027.md
 * rule 5): a 1.1 worker fails them permanently in the same way, and this
 * release requeues them once like the list above. Add each new roadmap kind
 * here, with its category in lib/email/categories.ts. Never list a kind
 * that already existed in 1.1.
 */
export const OUTBOX_KINDS_ADDED_AFTER_1_1: readonly string[] = [RETENTION_NOTICE_OUTBOX_KIND, CREW_SHIFT_SCHEDULE_KIND, CREW_SHIFT_CHANGE_KIND, ...SPONSOR_PORTAL_OUTBOX_KINDS, ...SPEAKER_PORTAL_OUTBOX_KINDS, ...ACCOUNT_LIFECYCLE_OUTBOX_KINDS, "proposal-received", "follower-confirm", "follower-new-event", ...DECISION_OUTBOX_KIND_LIST];
const OLDER_RELEASE_REQUEUE_WINDOW_MS = 7 * 86_400_000;

async function requeueKindsRejectedByOlderRelease() {
  await prisma.outboxMessage.updateMany({
    where: {
      status: OutboxStatus.FAILED,
      kind: { in: [...OUTBOX_KINDS_ADDED_AFTER_1_0, ...OUTBOX_KINDS_ADDED_AFTER_1_1] },
      attempts: 1,
      lastError: "PermanentOutboxError",
      createdAt: { gte: new Date(Date.now() - OLDER_RELEASE_REQUEUE_WINDOW_MS) },
    },
    data: { status: OutboxStatus.PENDING, availableAt: new Date(), lockedAt: null, lastError: "Requeued: an older release could not send this kind" },
  });
}

/** Deliver a small batch. Run this from a protected scheduler, never a request path. */
export async function deliverOutboxBatch(limit = 20) {
  const { sent, failed } = await deliverOutboxBatchWithCount(limit);
  return { sent, failed };
}

/**
 * As deliverOutboxBatch, plus how many due messages the batch picked up.
 * Messages dropped on purpose (a recipient who no longer matches, a link that
 * no longer works) count as neither sent nor failed, so only `due` tells the
 * drain loop whether the queue is empty.
 */
export type OutboxBatchOptions = {
  /**
   * Called after each message is claimed and before it is sent; false ends
   * the batch and hands the message back unchanged (the send budget for this
   * minute is spent, or the pass ran out of time). A message another worker
   * claimed first never uses the budget. The worker uses it for the shared
   * send rate.
   */
  reserve?: () => Promise<boolean>;
};

/**
 * Finishes a message the mail server refused as a hard bounce
 * (docs/EMAIL_BOUNCES.md): in one transaction it is marked failed with the
 * status code only (or deleted, if it carries a link that must not be kept),
 * the address gets an instance-wide HARD_BOUNCE suppression, and, when this
 * worker still held the claim, the broadcast's bounced count and the day's
 * hard-bounce count go up by one. Never retried: the mailbox does not exist.
 */
async function finishHardBounce(message: { id: string; kind: string; payload: Prisma.JsonValue; organisationId: string | null }, claimTime: Date, to: string, status: string) {
  // Without MFA_ENCRYPTION_KEY (development only) no suppression can be keyed; the message still finishes as bounced.
  const key = emailKeysConfigured() ? emailKey(to) : null;
  const broadcastId = broadcastIdOf(message);
  const capability = containsCapability(message.kind, message.payload);
  await prisma.$transaction(async (tx) => {
    const where = { id: message.id, status: OutboxStatus.PROCESSING, lockedAt: claimTime };
    const done = capability
      ? await tx.outboxMessage.deleteMany({ where })
      : await tx.outboxMessage.updateMany({ where, data: { status: OutboxStatus.FAILED, lockedAt: null, lastError: hardBounceLastError(status) } });
    if (key) await recordHardBounce(tx, { emailKey: key, source: "SMTP" });
    if (done.count !== 1) return;
    // A provider or bounce mailbox may report this bounce again later: it is counted once.
    if (!(await claimFeedbackReceipt(tx, message.id, "HARD_BOUNCE"))) return;
    if (broadcastId) await tx.eventBroadcast.updateMany(BROADCAST_TALLY.bounced(broadcastId));
    await addDeliveryCounts(tx, { organisationId: message.organisationId, counts: { hardBounces: 1 } });
  });
}

/**
 * Counts a soft bounce (mailbox full or not taking mail; docs/EMAIL_BOUNCES.md)
 * once per message; the message itself is retried as before. Best effort: a
 * failure here never changes how the message is handled.
 */
async function countSoftBounce(message: { id: string; organisationId: string | null }, to: string) {
  if (!emailKeysConfigured()) return;
  try {
    await recordSoftBounce({ emailKey: emailKey(to), source: "SMTP", organisationId: message.organisationId, outboxMessageId: message.id });
  } catch {
    console.warn("[outbox] a soft bounce could not be recorded");
  }
}

/**
 * While the bounce mailbox is on (docs/EMAIL_BOUNCES.md, source 2), the
 * message just went out with a VERP envelope sender (lib/email/transporter.ts):
 * remember its recipient key, organisation and broadcast for 30 days, so a
 * report that arrives after the outbox row is gone still finds them. Best
 * effort: a failure only means a report about this message is not matched.
 */
async function rememberSendForBounceMailbox(message: { id: string; kind: string; payload: Prisma.JsonValue; organisationId: string | null }) {
  const to = recipientOf(message.payload);
  if (typeof to !== "string" || !isVerpOutboxId(message.id)) return;
  try {
    await recordSentForBounceMailbox({ outboxMessageId: message.id, to, organisationId: message.organisationId, broadcastId: broadcastIdOf(message) });
  } catch {
    console.warn("[outbox] a sent message could not be recorded for the bounce mailbox");
  }
}

/** Writes the batch's sent count and raises any bounce or complaint alert now due. Never throws. */
async function finishDeliveryCounts(tally: ReturnType<typeof createDeliveryTally>, bouncesRecorded: boolean) {
  if (tally.total === 0 && !bouncesRecorded) return;
  try {
    await tally.flush();
    await checkEmailRateAlerts();
  } catch {
    console.warn("[outbox] daily delivery counts could not be saved");
  }
}

export async function deliverOutboxBatchWithCount(limit = 20, options: OutboxBatchOptions = {}): Promise<{ sent: number; failed: number; bounced: number; due: number; stopped: "budget" | "connection" | null }> {
  // Each message carries its signed reference header (lib/email/messageReference.ts).
  return withMessageReferences(() => deliverBatch(limit, options));
}

/** Attempts a message gets before it is failed for good (or deleted, if it carries a private link). */
const OUTBOX_MAX_ATTEMPTS = 8;
/** Stored as `lastError` for a message whose last attempt ended with the worker stopping while sending it. */
const STOPPED_WHILE_SENDING_ERROR = "Worker stopped while sending; no attempts left";

async function deliverBatch(limit: number, options: OutboxBatchOptions): Promise<{ sent: number; failed: number; bounced: number; due: number; stopped: "budget" | "connection" | null }> {
  // A worker may be interrupted after claiming a message. Return a stale claim
  // to the retry queue before processing new work so messages cannot be lost.
  // The claim already counted an attempt; a message with none left is failed
  // when it is next claimed, below.
  await prisma.outboxMessage.updateMany({
    where: {
      status: OutboxStatus.PROCESSING,
      lockedAt: { lt: new Date(Date.now() - 15 * 60_000) },
    },
    data: { status: OutboxStatus.PENDING, lockedAt: null },
  });
  await requeueKindsRejectedByOlderRelease();

  const messages = await dueMessages(Math.min(Math.max(limit, 1), 100));
  // Email templates read the instance name and logo synchronously; load them
  // (cached for a minute, never throws) before rendering this batch.
  if (messages.length > 0) await getInstanceBranding();
  // Read once per batch, like the transport's own copy of the setting.
  const bounceMailboxOn = messages.length > 0 && (await getBounceEnvelopeAddress().catch(() => null)) !== null;
  // Where the turned-on providers echo the reference back; none if this cannot be read.
  if (messages.length > 0) setReferenceProviders(await enabledEmailEventProviders().catch(() => []));

  let sent = 0;
  let failed = 0;
  let bounced = 0;
  let stopped: "budget" | "connection" | null = null;
  // Messages handed to the mail server, written to the day's counts once at the end.
  const tally = createDeliveryTally();
  for (const message of messages) {
    const claimTime = new Date();
    const claim = await prisma.outboxMessage.updateMany({
      where: { id: message.id, status: OutboxStatus.PENDING },
      data: { status: OutboxStatus.PROCESSING, lockedAt: claimTime, attempts: { increment: 1 } },
    });
    // Another pass or replica took it: no send from this minute's allowance is used.
    if (claim.count !== 1) continue;
    // A placeholder address left by anonymising (docs/PERSONAL_DATA.md) never
    // receives mail: drop the message before it uses any of the allowance.
    if (isAnonymisedEmail(recipientOf(message.payload))) {
      await finishMessage(broadcastIdOf(message), "skipped", (client) =>
        client.outboxMessage.deleteMany({ where: { id: message.id, status: OutboxStatus.PROCESSING, lockedAt: claimTime } }));
      continue;
    }
    // No attempts left, and the last one ended with the worker stopping while
    // sending it (the error handling below fails a message on its last
    // attempt, so only a stale claim gets here; earlier attempts may have
    // failed for any reason). Finish it as a permanent failure instead of
    // claiming it forever, without sending.
    if (message.attempts >= OUTBOX_MAX_ATTEMPTS) {
      const where = { id: message.id, status: OutboxStatus.PROCESSING, lockedAt: claimTime };
      const done = containsCapability(message.kind, message.payload)
        ? await prisma.outboxMessage.deleteMany({ where })
        : await finishMessage(broadcastIdOf(message), "failed", (client) => client.outboxMessage.updateMany({
            where,
            data: { status: OutboxStatus.FAILED, lockedAt: null, lastError: STOPPED_WHILE_SENDING_ERROR },
          }));
      if (done.count === 1) {
        reportOpsAlert({
          level: "error",
          source: "email",
          title: "Email delivery failed permanently: no attempts left after the worker stopped while sending it",
          // The reason an earlier attempt failed, if one did (bounded operational text).
          context: { kind: message.kind, attempt: message.attempts, previousError: message.lastError },
        });
      }
      failed += 1;
      continue;
    }
    if (options.reserve && !(await options.reserve())) {
      // The allowance is spent: hand the message back exactly as it was.
      await prisma.outboxMessage.updateMany({
        where: { id: message.id, status: OutboxStatus.PROCESSING, lockedAt: claimTime },
        data: { status: OutboxStatus.PENDING, lockedAt: null, attempts: message.attempts },
      });
      stopped = "budget";
      break;
    }
    const accountMail = ACCOUNT_OUTBOX_KINDS.includes(message.kind);
    if (!accountMail) await markOrganisationsServed("email", [message.organisationId]);
    // Set when the message goes back to the queue as it was: its class has then not used its turn.
    let returnedUnsent = false;

    try {
      const removeAfterDelivery = containsCapability(message.kind, message.payload);
      const stableMessageId = messageId(message.id);
      setCurrentMessageReference({ outboxMessageId: message.id, organisationId: message.organisationId, broadcastId: broadcastIdOf(message) });
      if (message.kind === "rsvp-confirmation") {
        const payload = asRsvpConfirmationPayload(message.payload);
        if (!payload) throw new PermanentOutboxError();
        const rsvp = await getCurrentRsvp(payload.checkInToken);
        if (!rsvp || rsvp.status !== payload.status || !stillAddressedTo(rsvp, payload.to)) {
          await prisma.outboxMessage.deleteMany({ where: { id: message.id, status: OutboxStatus.PROCESSING, lockedAt: claimTime } });
          continue;
        }
        const children = await familyTickets(payload.children, payload.to, (status) => status !== RsvpStatus.REJECTED, rsvp);
        const { children: _childTokens, ...ticket } = payload;
        void _childTokens;
        // Read from the row, not the payload: a ticket turned into (or out of) a crew ticket after queueing is worded as it is now; a sponsor staff pass names its sponsor.
        await sendRSVPConfirmation({ ...ticket, recipientName: greetingName(rsvp), calendarEvent: calendarEvent(rsvp), crew: rsvp?.isCrew === true, staffPassSponsor: rsvp?.sponsor?.name ?? null, speakerTicket: typeof rsvp?.speakerId === "string", messageId: stableMessageId, organisationId: message.organisationId, ...(children.length > 0 ? { children } : {}) });
      } else if (message.kind === "rsvp-status") {
        const payload = asRsvpStatusPayload(message.payload);
        if (!payload) throw new PermanentOutboxError();
        if (payload.approved) {
          const rsvp = await getCurrentRsvp(payload.checkInToken!);
          if (!rsvp || rsvp.status !== RsvpStatus.CONFIRMED || !stillAddressedTo(rsvp, payload.to)) {
            await prisma.outboxMessage.deleteMany({ where: { id: message.id, status: OutboxStatus.PROCESSING, lockedAt: claimTime } });
            continue;
          }
          const children = await familyTickets(payload.children, payload.to, (status) => status === RsvpStatus.CONFIRMED, rsvp);
          await sendRSVPConfirmation({
            to: payload.to,
            eventTitle: payload.eventTitle,
            status: RsvpStatus.CONFIRMED,
            checkInToken: payload.checkInToken,
            recipientName: greetingName(rsvp),
            calendarEvent: calendarEvent(rsvp),
            teamName: payload.teamName,
            messageId: stableMessageId,
            organisationId: message.organisationId,
            ...(children.length > 0 ? { children } : {}),
          });
        } else {
          // A declined family: one email naming everyone the decision applies to.
          const declined = await familyTickets(payload.children, payload.to, (status) => status === RsvpStatus.REJECTED, payload.checkInToken ? await getCurrentRsvp(payload.checkInToken) : null);
          const { children: _childTokens, checkInToken: _token, ...notice } = payload;
          void _childTokens;
          void _token;
          await sendApprovalNotification({ ...notice, messageId: stableMessageId, organisationId: message.organisationId, ...(declined.length > 0 ? { alsoFor: declined.map((child) => child.name) } : {}) });
        }
      } else if (message.kind === "group-booking") {
        const payload = asGroupBookingPayload(message.payload);
        if (!payload) throw new PermanentOutboxError();
        const booking = await prisma.passBooking.findUnique({
          where: { id: payload.bookingId },
          select: {
            contactName: true,
            manageTokenHash: true,
            eventGroup: { select: { title: true, timezone: true } },
            passes: {
              orderBy: { sortOrder: "asc" },
              select: {
                name: true,
                viewToken: true,
                rsvps: { where: { eventId: { not: null } }, select: { status: true, event: { select: { title: true, startDateTime: true, timezone: true, groupRole: true } } } },
              },
            },
          },
        });
        // The booking is gone, or the link was retired (another link was used
        // since, or a reissued link expired or was dropped unused): never
        // send a link that no longer works. A reissued link is live while it
        // waits beside the current one (lib/core/groupPasses.ts).
        const linkHash = hashPassManageToken(payload.manageToken);
        const linkLive = booking !== null && (booking.manageTokenHash === linkHash
          || (await prisma.verificationToken.count({ where: { identifier: pendingPassManageIdentifier(payload.bookingId), token: linkHash, expires: { gt: new Date() } } })) > 0);
        if (!booking || !linkLive) {
          await prisma.outboxMessage.deleteMany({ where: { id: message.id, status: OutboxStatus.PROCESSING, lockedAt: claimTime } });
          continue;
        }
        await sendGroupBookingEmail({
          to: payload.to,
          groupTitle: booking.eventGroup.title,
          contactName: booking.contactName,
          reason: payload.reason,
          managePath: passManagePath(payload.manageToken),
          printPath: booking.passes.length > 1 ? passPrintPath(booking.passes.map((pass) => pass.viewToken)) : undefined,
          passes: booking.passes.map((pass) => ({
            name: pass.name,
            passPath: passViewPath(pass.viewToken),
            events: pass.rsvps
              .filter((rsvp) => rsvp.event)
              .sort((a, b) => (a.event!.groupRole === b.event!.groupRole ? a.event!.startDateTime.getTime() - b.event!.startDateTime.getTime() : a.event!.groupRole === "MAIN_ENTRY" ? -1 : 1))
              .map((rsvp) => ({ title: rsvp.event!.title, when: formatDayTime(rsvp.event!.startDateTime, rsvp.event!.timezone), status: rsvp.status })),
          })),
          messageId: stableMessageId,
          organisationId: message.organisationId,
        });
      } else if (message.kind === "team-created") {
        const payload = asTeamCreatedPayload(message.payload);
        if (!payload) throw new PermanentOutboxError();
        const team = await prisma.team.findUnique({
          where: { id: payload.teamId },
          select: {
            name: true,
            joinToken: true,
            manageTokenHash: true,
            event: { select: { title: true, slug: true, organisation: { select: { slug: true } } } },
            leaderRsvp: { select: { guestName: true, user: { select: { name: true } } } },
          },
        });
        // The team was deleted, or the link was regenerated (or leadership
        // moved on) before delivery: never send a link that no longer works.
        if (!team || team.manageTokenHash !== hashTeamManageToken(payload.manageToken)) {
          await prisma.outboxMessage.deleteMany({ where: { id: message.id, status: OutboxStatus.PROCESSING, lockedAt: claimTime } });
          continue;
        }
        await sendTeamCreatedEmail({
          to: payload.to,
          eventTitle: team.event.title,
          teamName: team.name,
          managePath: teamManagePath(payload.manageToken),
          joinPath: teamJoinPath(team.event.organisation.slug, team.event.slug, team.joinToken),
          reason: payload.reason ?? "created",
          recipientName: team.leaderRsvp?.user?.name?.trim() || team.leaderRsvp?.guestName?.trim() || undefined,
          messageId: stableMessageId,
          organisationId: message.organisationId,
        });
      } else if (message.kind === "team-member-added") {
        const payload = asTeamMemberAddedPayload(message.payload);
        if (!payload) throw new PermanentOutboxError();
        const rsvp = await prisma.rSVP.findUnique({
          where: { checkInToken: payload.checkInToken },
          select: {
            status: true,
            guestName: true,
            ...rsvpAddressSelect,
            user: { select: { name: true, email: true } },
            event: { select: { title: true } },
            team: { select: { name: true } },
          },
        });
        if (!rsvp?.event || !rsvp.team || !stillAddressedTo(rsvp, payload.to)) {
          await prisma.outboxMessage.deleteMany({ where: { id: message.id, status: OutboxStatus.PROCESSING, lockedAt: claimTime } });
          continue;
        }
        await sendTeamMemberAddedEmail({
          to: payload.to,
          eventTitle: rsvp.event.title,
          teamName: rsvp.team.name,
          status: rsvp.status,
          checkInToken: payload.checkInToken,
          addedByName: payload.addedByName,
          recipientName: rsvp.user?.name?.trim() || rsvp.guestName?.trim() || undefined,
          messageId: stableMessageId,
          organisationId: message.organisationId,
        });
      } else if (message.kind === "registration-sign-in") {
        const payload = asRegistrationSignInPayload(message.payload);
        if (!payload) throw new PermanentOutboxError();
        await sendRegistrationSignInEmail({ ...payload, messageId: stableMessageId, organisationId: message.organisationId });
      } else if (message.kind === "submission-received") {
        const payload = asSubmissionReceivedPayload(message.payload);
        if (!payload) throw new PermanentOutboxError();
        const submission = await prisma.submission.findUnique({
          where: { id: payload.submissionId },
          select: {
            status: true,
            title: true,
            team: { select: { name: true } },
            event: { select: { title: true, slug: true, organisation: { select: { slug: true } } } },
          },
        });
        if (!submission || submission.status !== "SUBMITTED") {
          await prisma.outboxMessage.deleteMany({ where: { id: message.id, status: OutboxStatus.PROCESSING, lockedAt: claimTime } });
          continue;
        }
        await sendSubmissionReceivedEmail({
          to: payload.to,
          eventTitle: submission.event.title,
          projectTitle: submission.title,
          teamName: submission.team?.name,
          eventPath: `/${encodeURIComponent(submission.event.organisation.slug)}/${encodeURIComponent(submission.event.slug)}`,
          recipientName: payload.recipientName,
          messageId: stableMessageId,
          organisationId: message.organisationId,
        });
      } else if (message.kind === "proposal-received") {
        const payload = asProposalReceivedPayload(message.payload);
        if (!payload) throw new PermanentOutboxError();
        const proposal = await prisma.speakerProposal.findUnique({
          where: { id: payload.proposalId },
          select: {
            status: true,
            title: true,
            submitterName: true,
            manageTokenHash: true,
            format: { select: { name: true } },
            call: { select: { event: { select: { title: true, slug: true, organisation: { select: { slug: true } } } } } },
          },
        });
        // Gone, withdrawn before the receipt went, or the manage link was
        // replaced since: never send a receipt or a link that no longer works.
        const linkStale = payload.manageToken !== undefined && proposal?.manageTokenHash !== hashProposalManageToken(payload.manageToken);
        if (!proposal || proposal.status === "WITHDRAWN" || linkStale) {
          await prisma.outboxMessage.deleteMany({ where: { id: message.id, status: OutboxStatus.PROCESSING, lockedAt: claimTime } });
          continue;
        }
        const event = proposal.call.event;
        await sendProposalReceivedEmail({
          to: payload.to,
          eventTitle: event.title,
          proposalTitle: proposal.title,
          formatName: proposal.format?.name ?? "",
          recipientName: proposal.submitterName,
          // A proposal sent by email is edited through its private link; a signed-in speaker's on the call page.
          managePath: payload.manageToken ? proposalManagePath(payload.manageToken) : speakerCallPath(event.organisation.slug, event.slug),
          privateLink: Boolean(payload.manageToken),
          messageId: stableMessageId,
          organisationId: message.organisationId,
        });
      } else if (message.kind === "submission-link") {
        const payload = asSubmissionLinkPayload(message.payload);
        if (!payload) throw new PermanentOutboxError();
        const link = await prisma.submissionLink.findUnique({
          where: { rsvpId: payload.rsvpId },
          select: {
            tokenHash: true,
            rsvp: { select: { teamId: true, guestName: true, user: { select: { name: true } }, event: { select: { title: true } } } },
          },
        });
        // Regenerated, removed, or the registrant joined a team since: never
        // send a link that no longer works.
        if (!link || link.tokenHash !== hashSubmissionLinkToken(payload.token) || !link.rsvp.event || link.rsvp.teamId) {
          await prisma.outboxMessage.deleteMany({ where: { id: message.id, status: OutboxStatus.PROCESSING, lockedAt: claimTime } });
          continue;
        }
        await sendSubmissionLinkEmail({
          to: payload.to,
          eventTitle: link.rsvp.event.title,
          submitPath: submissionLinkPath(payload.token),
          recipientName: link.rsvp.user?.name?.trim() || link.rsvp.guestName?.trim() || undefined,
          messageId: stableMessageId,
          organisationId: message.organisationId,
        });
      } else if (message.kind === "account-deletion-scheduled" || message.kind === "email-change-verification" || message.kind === "email-changed-notice" || message.kind === "crew-removed-notice" || message.kind === "guest-data-link" || message.kind === "member-access-notice") {
        // Account deletion, email change and guests' data links (lib/accountLifecycleMail.ts).
        const outcome = await deliverAccountLifecycleMessage(message.kind, message.payload, stableMessageId);
        if (outcome === "invalid") throw new PermanentOutboxError();
        if (outcome === "drop") {
          await prisma.outboxMessage.deleteMany({ where: { id: message.id, status: OutboxStatus.PROCESSING, lockedAt: claimTime } });
          continue;
        }
      } else if (message.kind === FEEDBACK_CERTIFICATE_OUTBOX_KIND) {
        const outcome = await deliverFeedbackCertificateMail(message.payload, stableMessageId, message.organisationId);
        if (outcome === "invalid") throw new PermanentOutboxError();
        if (outcome === "drop") {
          await prisma.outboxMessage.deleteMany({ where: { id: message.id, status: OutboxStatus.PROCESSING, lockedAt: claimTime } });
          continue;
        }
      } else if (message.kind === "results-published") {
        const payload = asResultsPublishedPayload(message.payload);
        if (!payload) throw new PermanentOutboxError();
        const event = await prisma.event.findUnique({
          where: { id: payload.eventId },
          select: { title: true, slug: true, resultsPublishedAt: true, organisationId: true, organisation: { select: { slug: true } } },
        });
        if (!event?.resultsPublishedAt) {
          await prisma.outboxMessage.deleteMany({ where: { id: message.id, status: OutboxStatus.PROCESSING, lockedAt: claimTime } });
          continue;
        }
        // The entrant opted out of this event's (or the organisation's) emails since: drop it.
        const preference = await deliveryPreference({ kind: message.kind, to: payload.to, organisationId: event.organisationId, eventId: payload.eventId });
        if (preference.optedOut) {
          await prisma.outboxMessage.deleteMany({ where: { id: message.id, status: OutboxStatus.PROCESSING, lockedAt: claimTime } });
          continue;
        }
        await sendResultsPublishedEmail({
          to: payload.to,
          eventTitle: event.title,
          resultsPath: resultsPath(event.organisation.slug, event.slug),
          recipientName: payload.recipientName,
          messageId: stableMessageId,
          organisationId: message.organisationId,
          unsubscribe: preference.unsubscribe,
        });
      } else if (message.kind === "attendance-check") {
        const payload = asAttendanceCheckPayload(message.payload);
        if (!payload) throw new PermanentOutboxError();
        const check = await prisma.attendanceCheck.findUnique({
          where: { rsvpId: payload.rsvpId },
          select: {
            tokenHash: true,
            response: true,
            rsvp: { select: { status: true, eventId: true, guestName: true, user: { select: { name: true } } } },
            event: { select: { title: true, status: true, startDateTime: true, timezone: true, location: true, isOnline: true, attendanceCheckReleaseOnDecline: true, organisationId: true, organisation: { select: { name: true } } } },
          },
        });
        // Rotated by a reminder, removed with the registration, already
        // answered, or no longer confirmed: never send a stale question.
        if (
          !check ||
          check.tokenHash !== hashAttendanceToken(payload.token) ||
          check.response !== null ||
          check.rsvp.status !== RsvpStatus.CONFIRMED ||
          check.rsvp.eventId == null ||
          check.event.status === EventStatus.CANCELLED
        ) {
          await prisma.outboxMessage.deleteMany({ where: { id: message.id, status: OutboxStatus.PROCESSING, lockedAt: claimTime } });
          continue;
        }
        // The question expires when the event starts.
        if (!attendanceCheckOpen(check.event.startDateTime)) {
          await prisma.outboxMessage.deleteMany({ where: { id: message.id, status: OutboxStatus.PROCESSING, lockedAt: claimTime } });
          failed += 1;
          continue;
        }
        const preference = await deliveryPreference({ kind: message.kind, to: payload.to, organisationId: check.event.organisationId, eventId: check.rsvp.eventId });
        if (preference.optedOut) {
          await prisma.outboxMessage.deleteMany({ where: { id: message.id, status: OutboxStatus.PROCESSING, lockedAt: claimTime } });
          continue;
        }
        await sendAttendanceCheckEmail({
          to: payload.to,
          eventTitle: check.event.title,
          organisationName: check.event.organisation.name,
          startDateTime: check.event.startDateTime,
          timezone: check.event.timezone,
          location: check.event.isOnline ? "Online" : check.event.location,
          attendPath: attendancePath(payload.token),
          recipientName: check.rsvp.user?.name?.trim() || check.rsvp.guestName?.trim() || undefined,
          reminder: payload.reminder === true,
          releaseOnDecline: check.event.attendanceCheckReleaseOnDecline,
          messageId: stableMessageId,
          organisationId: message.organisationId,
          unsubscribe: preference.unsubscribe,
        });
      } else if (message.kind === "password-reset") {
        const payload = asPasswordResetPayload(message.payload);
        if (!payload) throw new PermanentOutboxError();
        if (isExpired(payload.expiresAt)) {
          await prisma.outboxMessage.deleteMany({ where: { id: message.id, status: OutboxStatus.PROCESSING, lockedAt: claimTime } });
          failed += 1;
          continue;
        }
        await sendPasswordResetEmail({ ...payload, messageId: stableMessageId });
      } else if (message.kind === "email-verification") {
        const payload = asEmailVerificationPayload(message.payload);
        if (!payload) throw new PermanentOutboxError();
        if (isExpired(payload.expiresAt)) {
          await prisma.outboxMessage.deleteMany({ where: { id: message.id, status: OutboxStatus.PROCESSING, lockedAt: claimTime } });
          failed += 1;
          continue;
        }
        await sendEmailVerificationEmail({ ...payload, messageId: stableMessageId });
      } else if (message.kind === "mfa-lockout-notice") {
        const payload = message.payload as Record<string, unknown> | null;
        if (!payload || typeof payload !== "object" || Array.isArray(payload) || !isEmail(payload.to)) throw new PermanentOutboxError();
        // A row without a surface (none exist yet) reads as a sign-in.
        await sendMfaLockoutNoticeEmail({ to: payload.to, surface: isMfaLockoutSurface(payload.surface) ? payload.surface : "sign_in", messageId: stableMessageId });
      } else if (message.kind === "event-invite") {
        const payload = asEventInvitePayload(message.payload);
        if (!payload) throw new PermanentOutboxError();
        if (isExpired(payload.expiresAt)) {
          await prisma.outboxMessage.deleteMany({ where: { id: message.id, status: OutboxStatus.PROCESSING, lockedAt: claimTime } });
          failed += 1;
          continue;
        }
        // The preference is per event, so the invitation needs its event:
        // by id (slugs can change after queueing), or by slugs for an
        // invitation queued before the id was stored. An event that cannot
        // be found is gone or renamed past its link: the invitation is
        // dropped rather than sent with an organisation-wide unsubscribe.
        const invited = await findInvitedEvent(payload, message.organisationId);
        if (!invited) {
          await prisma.outboxMessage.deleteMany({ where: { id: message.id, status: OutboxStatus.PROCESSING, lockedAt: claimTime } });
          continue;
        }
        const preference = await deliveryPreference({ kind: message.kind, to: payload.to, organisationId: invited.organisationId, eventId: invited.id });
        if (preference.optedOut) {
          await prisma.outboxMessage.deleteMany({ where: { id: message.id, status: OutboxStatus.PROCESSING, lockedAt: claimTime } });
          continue;
        }
        // The current slugs, so a renamed event's invitation still links to it.
        await sendEventInvitation({ ...payload, orgSlug: invited.organisation.slug, eventSlug: invited.slug, messageId: stableMessageId, organisationId: message.organisationId, unsubscribe: preference.unsubscribe });
      } else if (message.kind === "collaborator-invite") {
        const payload = asCollaboratorInvitePayload(message.payload);
        if (!payload) throw new PermanentOutboxError();
        if (isExpired(payload.expiresAt)) {
          await prisma.outboxMessage.deleteMany({ where: { id: message.id, status: OutboxStatus.PROCESSING, lockedAt: claimTime } });
          failed += 1;
          continue;
        }
        await sendCollaboratorInvitation({ ...payload, messageId: stableMessageId });
      } else if (message.kind === "event-broadcast") {
        const payload = asEventBroadcastPayload(message.payload);
        if (!payload) throw new PermanentOutboxError();
        const [broadcast, rsvp] = await Promise.all([
          prisma.eventBroadcast.findUnique({
            where: { id: payload.broadcastId },
            select: { subject: true, body: true, design: true, statuses: true, attendance: true, essentialNotice: true, eventId: true, event: { select: { ...broadcastEventSelect, organisationId: true } } },
          }),
          prisma.rSVP.findUnique({
            where: { id: payload.rsvpId },
            select: { eventId: true, status: true, checkedInAt: true, checkInToken: true, guestName: true, guestEmail: true, crewMember: { select: { email: true } }, user: { select: { name: true, email: true } }, pass: { select: { viewToken: true, booking: { select: { contactName: true, contactEmail: true } } } } },
          }),
        ]);
        // The broadcast or registration was removed, the registration no
        // longer belongs to the audience it was selected for, or its address
        // was corrected since. Drop silently rather than sending wording that
        // no longer applies, or a ticket link to an address that is not theirs.
        // Counted as skipped on the broadcast (a removed broadcast has no row to count on).
        if (!broadcast || !rsvp || rsvp.eventId !== broadcast.eventId || !rsvpMatchesBroadcastAudience(rsvp, broadcast) || !stillAddressedTo(rsvp, payload.to)) {
          await finishMessage(broadcast ? payload.broadcastId : null, "skipped", (client) =>
            client.outboxMessage.deleteMany({ where: { id: message.id, status: OutboxStatus.PROCESSING, lockedAt: claimTime } }));
          continue;
        }
        // The recipient opted out of this event's (or the organisation's)
        // emails, possibly while this broadcast was draining: skipped too.
        // An essential notice the organiser marked (cancelled, or a new date,
        // time or venue) is essential mail: always sent, with no unsubscribe link.
        const preference = broadcast.essentialNotice
          ? { optedOut: false, unsubscribe: null }
          : await deliveryPreference({ kind: message.kind, to: payload.to, organisationId: broadcast.event.organisationId, eventId: broadcast.eventId });
        if (preference.optedOut) {
          await finishMessage(payload.broadcastId, "skipped", (client) =>
            client.outboxMessage.deleteMany({ where: { id: message.id, status: OutboxStatus.PROCESSING, lockedAt: claimTime } }));
          continue;
        }
        // A pass registration (docs/EVENT_GROUPS.md) shares its address with
        // the rest of its booking, and recipients are one per address: greet
        // the booking's contact and link the pass page, not one person's ticket.
        const variables = broadcastVariablesFor(broadcast.event, rsvp.pass
          ? {
              name: rsvp.pass.booking.contactName.trim() || null,
              ticketUrl: rsvp.status === RsvpStatus.CONFIRMED ? broadcastPassUrl(rsvp.pass.viewToken) : null,
            }
          : {
              name: rsvp.user?.name?.trim() || rsvp.guestName?.trim() || null,
              ticketUrl: rsvp.status === RsvpStatus.CONFIRMED ? broadcastTicketUrl(rsvp.checkInToken) : null,
              feedbackTicketToken: rsvp.status === RsvpStatus.CONFIRMED ? rsvp.checkInToken : null,
            }, payload.broadcastId);
        const bodyHtml = renderBroadcastHtml(broadcast.body, variables);
        await sendEventBroadcast({
          to: payload.to,
          subject: renderBroadcastTemplate(broadcast.subject, variables),
          bodyHtml,
          bodyText: broadcastHtmlToText(bodyHtml),
          eventTitle: broadcast.event.title,
          organisationName: broadcast.event.organisation.name,
          design: isBroadcastDesign(broadcast.design) ? broadcast.design : undefined,
          brand: broadcastBrandFor(broadcast.event, payload.broadcastId),
          messageId: stableMessageId,
          unsubscribe: preference.unsubscribe,
        });
      } else if (message.kind === "event-broadcast-test") {
        const payload = asEventBroadcastTestPayload(message.payload);
        if (!payload) throw new PermanentOutboxError();
        const event = await prisma.event.findUnique({ where: { id: payload.eventId }, select: broadcastEventSelect });
        if (!event) {
          await prisma.outboxMessage.deleteMany({ where: { id: message.id, status: OutboxStatus.PROCESSING, lockedAt: claimTime } });
          continue;
        }
        const variables = sampleBroadcastVariables({
          title: event.title,
          startDateTime: event.startDateTime,
          timezone: event.timezone,
          location: event.location,
          isOnline: event.isOnline,
          eventUrl: broadcastEventUrl(event.organisation.slug, event.slug),
          organisationName: event.organisation.name,
        }, payload.recipientName ?? null);
        // If the organiser receiving the test is confirmed for this event themselves,
        // the ticket button opens their own ticket, so the whole flow can be checked.
        // (Tests only ever go to the signed-in organiser's own verified address.)
        const ownRsvp = await prisma.rSVP.findFirst({
          where: {
            eventId: payload.eventId,
            status: RsvpStatus.CONFIRMED,
            // The organiser's own ticket, never a child registered with their address.
            NOT: [{ attendeeKey: { startsWith: "child:" } }, { pass: { is: { isChild: true } } }],
            OR: [{ user: { email: { equals: payload.to, mode: "insensitive" } } }, { guestEmail: { equals: payload.to, mode: "insensitive" } }],
          },
          select: { checkInToken: true },
        });
        if (ownRsvp) variables.ticketLink = broadcastTicketUrl(ownRsvp.checkInToken);
        const bodyHtml = renderBroadcastHtml(payload.body, variables);
        await sendEventBroadcast({
          to: payload.to,
          subject: `[Test] ${renderBroadcastTemplate(payload.subject, variables)}`,
          bodyHtml,
          bodyText: broadcastHtmlToText(bodyHtml),
          eventTitle: event.title,
          organisationName: event.organisation.name,
          design: isBroadcastDesign(payload.design) ? payload.design : undefined,
          brand: broadcastBrandFor(event),
          messageId: stableMessageId,
        });
      } else if (message.kind === "follower-confirm") {
        const payload = asFollowerConfirmPayload(message.payload);
        if (!payload) throw new PermanentOutboxError();
        const follow = await prisma.organisationFollower.findUnique({
          where: { confirmTokenHash: hashFollowToken(payload.token) },
          select: { email: true, confirmedAt: true, confirmExpiresAt: true, organisation: { select: { name: true, slug: true } } },
        });
        // Replaced by a newer link, already confirmed, expired or unfollowed: never send a stale link.
        if (!follow || follow.confirmedAt || !follow.confirmExpiresAt || follow.confirmExpiresAt <= new Date() || follow.email !== payload.to) {
          await prisma.outboxMessage.deleteMany({ where: { id: message.id, status: OutboxStatus.PROCESSING, lockedAt: claimTime } });
          continue;
        }
        await sendFollowerConfirmEmail({
          to: payload.to,
          organisationName: follow.organisation.name,
          organisationPath: `/${follow.organisation.slug}`,
          confirmPath: followConfirmPath(payload.token),
          messageId: stableMessageId,
          organisationId: message.organisationId,
        });
      } else if (message.kind === "follower-new-event") {
        const payload = asFollowerNewEventPayload(message.payload);
        if (!payload) throw new PermanentOutboxError();
        const event = await prisma.event.findUnique({
          where: { id: payload.eventId },
          select: {
            title: true,
            slug: true,
            status: true,
            privacyType: true,
            listedPublicly: true,
            startDateTime: true,
            endDateTime: true,
            timezone: true,
            location: true,
            isOnline: true,
            organisationId: true,
            page: { select: { isPublished: true } },
            organisation: { select: { name: true, slug: true } },
          },
        });
        // The event was taken offline, made private, cancelled or has ended
        // since; or the person stopped following: drop it.
        const stillFollowing = event
          ? (await prisma.organisationFollower.count({ where: { organisationId: event.organisationId, email: payload.to, confirmedAt: { not: null } } })) > 0
          : false;
        if (!event || !stillFollowing || !announcementStillDeliverable({ ...event, pageReleased: event.page?.isPublished ?? null })) {
          await prisma.outboxMessage.deleteMany({ where: { id: message.id, status: OutboxStatus.PROCESSING, lockedAt: claimTime } });
          continue;
        }
        const preference = await deliveryPreference({ kind: message.kind, to: payload.to, organisationId: event.organisationId });
        if (preference.optedOut) {
          await prisma.outboxMessage.deleteMany({ where: { id: message.id, status: OutboxStatus.PROCESSING, lockedAt: claimTime } });
          continue;
        }
        await sendFollowerNewEventEmail({
          to: payload.to,
          organisationName: event.organisation.name,
          organisationPath: `/${event.organisation.slug}`,
          eventTitle: event.title,
          eventPath: `/${event.organisation.slug}/${event.slug}`,
          startDateTime: event.startDateTime,
          endDateTime: event.endDateTime,
          timezone: event.timezone,
          location: event.isOnline ? "Online" : event.location,
          messageId: stableMessageId,
          organisationId: message.organisationId,
          unsubscribe: preference.unsubscribe,
        });
      } else if (message.kind === RETENTION_NOTICE_OUTBOX_KIND) {
        const payload = asRetentionNoticePayload(message.payload);
        if (!payload) throw new PermanentOutboxError();
        // Only to someone who is still an owner, at the address on their account.
        const owner = await prisma.membership.findFirst({
          where: { organisationId: payload.organisationId, userId: payload.userId, role: "OWNER" },
          select: { user: { select: { email: true } }, organisation: { select: { name: true, slug: true } } },
        });
        // A notice that a policy change withdrew, or a resend replaced, is not sent.
        if (!owner || owner.user.email?.toLowerCase() !== payload.to.toLowerCase() || !(await isRetentionNoticeCurrent(payload.noticeBatch))) {
          await prisma.outboxMessage.deleteMany({ where: { id: message.id, status: OutboxStatus.PROCESSING, lockedAt: claimTime } });
          continue;
        }
        await sendRetentionNoticeEmail({
          to: payload.to,
          organisationName: owner.organisation.name,
          organisationSlug: owner.organisation.slug,
          items: payload.items,
          more: payload.more,
          messageId: stableMessageId,
        });
        // The 14 days before any removal start now (lib/retention/notices.ts). Never fail a sent email over this:
        // an unrecorded delivery only means the notice is sent again later.
        await markRetentionNoticeDelivered(payload.noticeBatch, new Date()).catch((error) => {
          logOpsError("[retention] could not record a delivered retention notice", { level: "warning", source: "retention", title: "Retention notice delivery not recorded", error });
        });
      } else if (CREW_SHIFT_OUTBOX_KINDS.includes(message.kind)) {
        // Volunteer shift emails (docs/VOLUNTEER_SHIFTS.md), read fresh at delivery.
        const outcome = await deliverCrewShiftEmail(message.kind, message.payload, { messageId: stableMessageId, organisationId: message.organisationId });
        if (outcome === "invalid") throw new PermanentOutboxError();
        if (outcome === "dropped") {
          await prisma.outboxMessage.deleteMany({ where: { id: message.id, status: OutboxStatus.PROCESSING, lockedAt: claimTime } });
          continue;
        }
      } else if (message.kind === "email-template-test") {
        const payload = asEmailTemplateTestPayload(message.payload);
        if (!payload) throw new PermanentOutboxError();
        await sendEmailTemplateTest({ ...payload, messageId: stableMessageId });
      } else if (isProposalDecisionKind(message.kind)) {
        const outcome = await deliverProposalDecision(message.kind, message.payload, { messageId: stableMessageId, organisationId: message.organisationId });
        if (outcome === "invalid") throw new PermanentOutboxError();
        if (outcome === "dropped") {
          await prisma.outboxMessage.deleteMany({ where: { id: message.id, status: OutboxStatus.PROCESSING, lockedAt: claimTime } });
          continue;
        }
      } else if (isSpeakerPortalOutboxKind(message.kind)) {
        // Speaker portal link and share kit (lib/speakerPortalOutbox.ts).
        const delivery = await deliverSpeakerPortalMessage(message.kind, message.payload, { messageId: stableMessageId, organisationId: message.organisationId });
        if (delivery === "invalid") throw new PermanentOutboxError();
        if (delivery === "dropped") {
          await prisma.outboxMessage.deleteMany({ where: { id: message.id, status: OutboxStatus.PROCESSING, lockedAt: claimTime } });
          continue;
        }
      } else if (isSponsorPortalOutboxKind(message.kind)) {
        // Sponsor portal link and share kit (lib/sponsorPortalOutbox.ts).
        const delivery = await deliverSponsorPortalMessage(message.kind, message.payload, { messageId: stableMessageId, organisationId: message.organisationId });
        if (delivery === "invalid") throw new PermanentOutboxError();
        if (delivery === "dropped") {
          await prisma.outboxMessage.deleteMany({ where: { id: message.id, status: OutboxStatus.PROCESSING, lockedAt: claimTime } });
          continue;
        }
      } else {
        throw new PermanentOutboxError();
      }
      if (removeAfterDelivery) {
        await prisma.outboxMessage.deleteMany({ where: { id: message.id, status: OutboxStatus.PROCESSING, lockedAt: claimTime } });
      } else {
        await finishMessage(broadcastIdOf(message), "delivered", (client) => client.outboxMessage.updateMany({
          where: { id: message.id, status: OutboxStatus.PROCESSING, lockedAt: claimTime },
          data: { status: OutboxStatus.SENT, sentAt: new Date(), lockedAt: null, lastError: null },
        }));
      }
      sent += 1;
      tally.sent(message.organisationId);
      if (bounceMailboxOn) await rememberSendForBounceMailbox(message);
    } catch (error) {
      if (isSmtpConnectionError(error) && isSmtpErrorBeforeMessage(error)) {
        // A login, or a connection that never got as far as this message, says
        // nothing about the message: put it back as it was (no attempt used) and
        // end the batch, so the rest of the queue waits for the next pass
        // instead of prolonging a provider lockout.
        await prisma.outboxMessage.updateMany({
          where: { id: message.id, status: OutboxStatus.PROCESSING, lockedAt: claimTime },
          data: { status: OutboxStatus.PENDING, availableAt: new Date(), lockedAt: null, attempts: message.attempts, lastError: describeOperationalError(error) },
        });
        reportOpsAlert({
          level: "warning",
          source: "email",
          title: "Email delivery paused: the SMTP login or connection failed",
          error,
          context: { kind: message.kind },
        });
        failed += 1;
        stopped = "connection";
        returnedUnsent = true;
        break;
      }
      // A refusal about this recipient's mailbox (docs/EMAIL_BOUNCES.md). A
      // hard bounce finishes the message now instead of retrying it for hours;
      // a soft bounce is counted and then retried like any failure. Neither is
      // an operational problem, so neither raises an alert of its own (the
      // daily bounce rate does).
      const bounce = classifySmtpRejection(error);
      const recipient = recipientOf(message.payload);
      if (bounce?.kind === "hard" && typeof recipient === "string") {
        await finishHardBounce(message, claimTime, recipient, bounce.status);
        tally.sent(message.organisationId);
        bounced += 1;
        continue;
      }
      if (bounce?.kind === "soft" && typeof recipient === "string") await countSoftBounce(message, recipient);
      // Everything else uses an attempt with the normal backoff. That includes a
      // connection lost or refused (421) while this message was being sent: the
      // message itself may be the cause, or the server may have accepted it
      // before the reply was lost, so it must neither stay first in line every
      // pass nor be resent without limit. A connection error still ends the
      // pass, since the connection is likely gone.
      const connectionLost = isSmtpConnectionError(error);
      const attempts = message.attempts + 1;
      const retryAt = new Date(Date.now() + retryDelayMs(message.kind, attempts));
      const terminal = error instanceof PermanentOutboxError || attempts >= OUTBOX_MAX_ATTEMPTS;
      if (containsCapability(message.kind, message.payload) && terminal) {
        await prisma.outboxMessage.deleteMany({ where: { id: message.id, status: OutboxStatus.PROCESSING, lockedAt: claimTime } });
      } else {
        // Only a permanent failure finishes the message (and counts on its broadcast); a retry does not.
        await finishMessage(terminal ? broadcastIdOf(message) : null, "failed", (client) => client.outboxMessage.updateMany({
          where: { id: message.id, status: OutboxStatus.PROCESSING, lockedAt: claimTime },
          data: {
            status: terminal ? OutboxStatus.FAILED : OutboxStatus.PENDING,
            availableAt: retryAt,
            lockedAt: null,
            lastError: describeOperationalError(error),
          },
        }));
      }
      if (!bounce) {
        reportOpsAlert({
          level: terminal ? "error" : "warning",
          source: "email",
          title: terminal ? "Email delivery failed permanently" : "Email delivery failed; will retry",
          error,
          context: { kind: message.kind, attempt: attempts },
        });
      }
      failed += 1;
      if (connectionLost) {
        stopped = "connection";
        break;
      }
    } finally {
      // The class used one of this pass's sends (handed over, bounced, failed
      // with an attempt, or dropped), so the other class starts the next
      // batch. Counting only handed-over mail would let a class whose
      // messages keep being dropped or refused start every batch.
      if (!returnedUnsent) await markEmailClassServed(accountMail ? "account" : "tenant");
    }
  }
  await finishDeliveryCounts(tally, bounced > 0);
  return { sent, failed, bounced, due: messages.length, stopped };
}
