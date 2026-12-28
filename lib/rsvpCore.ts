import {
  EventPrivacyType,
  EventStatus,
  Prisma,
  RegistrationFieldType,
  RegistrationMode,
  RsvpStatus,
  SoloPolicy,
} from "@prisma/client";
import { prisma } from "@/lib/db";
import { setRsvpChangeReason } from "@/lib/rsvpStatusHistory";
import { ANSWER_CHOICES_MAX, ANSWER_DATE_TEXT_MAX, ANSWER_NUMBER_TEXT_MAX, ANSWER_PHONE_TEXT_MAX, DEFAULT_MAX_LENGTH, EMAIL_ANSWER_MAX_LENGTH, OTHER_MAX_LENGTH, isBasicEmailAddress, parseFieldSettings, visibleFieldKeys } from "@/lib/registrationFields";
import {
  isValidAttendeeName,
  isValidStoredAttendeeName,
  manualRsvpSchema,
  rsvpGuestSchema,
  rsvpLoggedInSchema,
  teamNameKey,
  type ChildRegistration,
  type TeamRegistrationIntent,
} from "@/lib/validators";
import type { ActionResult } from "@/app/actions/org";
import { flattenZodErrors } from "@/app/actions/utils";
import { enqueueRegistrationSignIn, enqueueRsvpConfirmation, enqueueTeamCreated, guestTicketEmailDelayed } from "@/lib/outbox";
import { checkRateLimitById, rateLimitSubject } from "@/lib/rateLimit";
import { countConfirmedUnits, takesCapacity } from "@/lib/teamUnits";
import { generateTeamManageToken, generateTeamToken } from "@/lib/teamToken";
import { emitWebhookEvent } from "@/lib/webhooks/emit";
import { isRegistrationClosed } from "@/lib/registrationCutoff";
import { onlinePlacesLeft, takesOnlineRegistration } from "@/lib/walkInRules";
import { countEventPlacesTx, holdsWalkInPlaces, onlineShareFullTx } from "@/lib/eventPlaces";
import { CAPACITY_TRANSACTION_OPTIONS, isTransactionBusyError, REGISTRATION_BUSY_MESSAGE } from "@/lib/transactionBusy";
import { groupPagePath } from "@/lib/passTokens";
import { GUARDIAN_CONSENT_VERSION } from "@/lib/guardianConsent";
import { TEAM_ENTRY_LOCKED, teamEntryLockedTx } from "@/lib/core/submissionLifecycle";
import {
  CHILD_CONSENT_REQUIRED,
  CHILDREN_NOT_TAKEN,
  CHILD_KEY_PREFIX,
  childAttendeeKey,
  childNameProblem,
  childrenShortOfPlaces,
  childrenShortOfPlacesMessage,
  tooManyChildrenMessage,
} from "@/lib/childRegistration";
import {
  isValidInternationalPhone,
  normalizeInternationalPhone,
  phoneValidationMessage,
} from "@/lib/phone";

function normalizeGuestEmail(email: string) {
  return email.trim().toLowerCase();
}

class RsvpTargetClosedError extends Error {}

/** The answer for an event slug that does not exist, is not published, or is closed. */
export const EVENT_NOT_OPEN = "This event is not open for RSVP.";
/** The answer for an unknown organisation or series date. */
const EVENT_NOT_FOUND = "Event not found.";
export const INVITE_ONLY_NOT_INVITED = "This event is invite-only. Use the email you were invited with.";
export const SIGNED_IN_DUPLICATE = "You have already RSVP’d for this event.";
export const EMAIL_DUPLICATE = "This email is already registered for this event.";

/**
 * Whether a caller who is not on the invite list may be told that an
 * invite-only event or series exists. Its page is a 404 for everyone else
 * (lib/publicEventAccess.ts), so registration must not confirm it either:
 * only people who already see it in their dashboard get the explanation,
 * that is organisation members and co-organisers of that event or series.
 * A signed-out caller never does.
 */
async function mayKnowInviteOnlyTarget(userId: string | null, organisationId: string, target: { eventId: string } | { eventSeriesId: string }): Promise<boolean> {
  if (!userId) return false;
  const [membership, grant] = await Promise.all([
    prisma.membership.findUnique({ where: { userId_organisationId: { userId, organisationId } }, select: { id: true } }),
    prisma.eventCollaborator.findFirst({ where: { userId, ...target }, select: { id: true } }),
  ]);
  return Boolean(membership || grant);
}

/** The same person already holds a registration for this event or date (by account or by email). */
export class DuplicateRegistrationError extends Error {}

/**
 * The registration this person already holds for an event or series date,
 * found by either key: the account (`user:<id>`, or an account whose email
 * matches) or the email address (`guest:<email>`, or a guest row with that
 * email, case-insensitively). Event-group pass registrations (`pass:<id>`)
 * are exempt: one booking contact registers several people. So are children a
 * parent registered (`child:<parentRsvpId>:<n>`). Call it inside
 * the transaction that holds the Event (or EventSeries/EventInstance) row
 * lock, so a concurrent registration under the other key cannot slip past.
 */
export async function findPersonRegistrationTx(
  tx: Prisma.TransactionClient,
  target: { eventId: string } | { eventInstanceId: string },
  person: { email: string; userId?: string | null },
  /** An organiser editing a registration's email: that registration itself does not count. */
  excludeRsvpId?: string,
) {
  const email = normalizeGuestEmail(person.email);
  return tx.rSVP.findFirst({
    where: {
      ...target,
      passId: null,
      // A child registered by a parent shares the parent's email but is never
      // the parent (docs/FEATURES.md, "Registering children").
      NOT: { attendeeKey: { startsWith: CHILD_KEY_PREFIX } },
      ...(excludeRsvpId ? { id: { not: excludeRsvpId } } : {}),
      OR: [
        { attendeeKey: `guest:${email}` },
        { guestEmail: { equals: email, mode: "insensitive" } },
        { user: { email: { equals: email, mode: "insensitive" } } },
        ...(person.userId ? [{ userId: person.userId }] : []),
      ],
    },
    // A person can hold their own registration, a speaker ticket
    // (docs/SPEAKER_PORTAL.md) and a sponsor staff pass (lib/sponsorStaff.ts)
    // under one email. Their own registration always answers first, so a
    // resend or a door lookup never picks an issued ticket.
    orderBy: [{ sponsorId: { sort: "asc", nulls: "first" } }, { speakerId: { sort: "asc", nulls: "first" } }, { createdAt: "asc" }, { id: "asc" }],
    select: { id: true, status: true, checkInToken: true },
  });
}

function isRsvpTargetClosedError(error: unknown): error is RsvpTargetClosedError {
  return error instanceof RsvpTargetClosedError;
}

/** A team or event-group rule refused the registration; the message is safe to show. */
export class RegistrationRuleError extends Error {
  constructor(message: string, readonly code?: "TEAM_REQUIRED" | "PASS_REQUIRED") {
    super(message);
  }
}

export const WALK_IN_ONLY_REGISTRATION = "This event takes no online registration. Register at the door when you arrive.";

export const GROUPED_EVENT_REGISTRATION = "This event is part of an event group. Register through the group instead.";

/** The PASS_REQUIRED message, pointing at the group page when the group is published. */
function groupedEventMessage(group: { slug: string; isPublished: boolean; organisation: { slug: string } } | null): string {
  if (!group?.isPublished) return GROUPED_EVENT_REGISTRATION;
  // Absolute when the public address is configured, so app clients get a usable link.
  const base = process.env.NEXT_PUBLIC_BASE_URL?.trim().replace(/\/$/, "") ?? "";
  return `This event is part of an event group. Register on the group page: ${base}${groupPagePath(group.organisation.slug, group.slug)}`;
}

function registrationRuleFailure(error: RegistrationRuleError): { ok: false; error: string; code?: "TEAM_REQUIRED" | "PASS_REQUIRED" } {
  return error.code ? { ok: false, error: error.message, code: error.code } : { ok: false, error: error.message };
}

function isUniqueViolationOn(error: unknown, column: string) {
  if (typeof error !== "object" || error === null || (error as { code?: string }).code !== "P2002") return false;
  const target = (error as { meta?: { target?: unknown } }).meta?.target;
  return Array.isArray(target) ? target.includes(column) : typeof target === "string" && target.includes(column);
}

export function decideRsvpStatus(params: {
  capacity: number | null;
  confirmedCount: number;
  privacyType: EventPrivacyType;
  /**
   * Someone is already on the waitlist of an event with a place limit. A
   * newcomer then queues behind them even when a place is free (an organiser
   * deleted a registration or raised the capacity; promotion after those is
   * manual, docs/CREW.md), so a new sign-up never takes a place ahead of the
   * people already waiting. Ignored without a limit.
   */
  waitlistWaiting?: boolean;
  /**
   * "Registration and walk-in" events that hold places for the door
   * (docs/EVENT_GROUPS.md, "Places"): the online registrations already use
   * every place not held, so a new one waits although a place is free.
   */
  onlineShareFull?: boolean;
}): RsvpStatus {
  const { capacity, confirmedCount, privacyType } = params;
  const full = capacity != null && (confirmedCount >= capacity || params.waitlistWaiting === true || params.onlineShareFull === true);

  if (privacyType === EventPrivacyType.APPROVAL_REQUIRED) {
    return RsvpStatus.PENDING_APPROVAL;
  }
  if (full) {
    return RsvpStatus.WAITLISTED;
  }
  return RsvpStatus.CONFIRMED;
}

type RsvpTarget = { eventId: string } | { eventInstanceId: string };

/**
 * Locks the event/occurrence row before counting confirmed attendees. This
 * serializes admissions for a capacity while retaining a database constraint
 * as the final duplicate-registration guard.
 *
 * Under the same lock it looks for a registration the person already holds
 * by either key (`findPersonRegistrationTx`): a guest email and an account
 * are one person when the account has that email. `onDuplicate` decides the
 * answer (see the parameter). Returns `id`/`checkInToken` null when no
 * registration was made.
 */
async function reserveRsvp(params: {
  target: RsvpTarget;
  capacity: number | null;
  privacyType: EventPrivacyType;
  data: Omit<Prisma.RSVPUncheckedCreateInput, "status">;
  notification: { to: string; eventTitle: string };
  /** Runs after the registration (and any children's) are created; `childRsvpIds` in the order given. */
  afterCreate?: (tx: Prisma.TransactionClient, rsvpId: string, childRsvpIds: string[]) => Promise<void>;
  /**
   * Names of the person's own children to register with them in the same
   * transaction (docs/FEATURES.md, "Registering children"). One-off events
   * only; the caller checked the names and the consent. Re-checked here
   * under the Event row lock: the event must still allow children, within
   * its limit, and individual registration.
   */
  children?: readonly string[];
  /** The parent's name, kept on each child's registration with the parent's email and the consent record. */
  childGuardianName?: string;
  enforceOpen?: boolean;
  /** How to register on a TEAM event; omitted means solo. Ignored for INDIVIDUAL events except that team intents are refused. */
  team?: TeamRegistrationIntent;
  /** Organiser manual add: a solo registration is allowed even on a TEAMS_ONLY event. */
  allowSoloWithoutTeam?: boolean;
  /** Who registers: the email the ticket goes to, and the account when signed in. */
  person: { email: string; userId: string | null };
  /**
   * When the person is already registered:
   * - "refuse" throws `DuplicateRegistrationError` (signed-in callers and
   *   organisers, who may be told).
   * - "answer-as-new" is the signed-out guest form, where anyone can type any
   *   address: no registration is made, the caller gets the answer a new
   *   registration would get, and the address is sent its existing ticket.
   *   An address that belongs to an account is treated the same way and is
   *   sent a "sign in to register" notice instead of being registered as a
   *   guest (D1 option C in the December 2026 audit).
   */
  onDuplicate: "refuse" | "answer-as-new";
  /** Site-relative public page of the event or date, for the "sign in to register" notice. */
  eventPath: string;
  /**
   * Queue the registration confirmation (with the ticket) for a new
   * registration. Default true. Only a machine API client's registration
   * may turn it off (its `notify`, off by default, docs/DECISIONS.md); the
   * team-created email and the duplicate answers are unaffected.
   */
  sendConfirmation?: boolean;
  /**
   * Set to whether this call queued an email to the person's address: a new
   * registration's confirmation, or a repeat's notice that passed
   * `registrationNotice`. For the callers' per-mailbox limits only
   * (recordGuestConfirmation); never part of any answer.
   */
  emailReport?: { queuedEmail: boolean };
}) {
  const queued = (value: boolean) => { if (params.emailReport) params.emailReport.queuedEmail = value; };
  // A guest's own sign-up (no account, not an organiser's manual add): its
  // confirmation waits behind the organisation's other mail (lib/outbox.ts).
  const guestInitiated = !params.data.userId && params.enforceOpen !== false;
  const childNames = params.children ?? [];
  const reservation = await prisma.$transaction(async (tx) => {
    await setRsvpChangeReason(tx, "register");
    let capacity = params.capacity;
    let privacyType = params.privacyType;
    let teamEvent: { registrationMode: RegistrationMode; teamMaxSize: number | null; soloPolicy: SoloPolicy } | null = null;
    /** The locked event's place settings, for the online share of "registration and walk-in" events. */
    let placesEvent: (Parameters<typeof holdsWalkInPlaces>[0] & { id: string }) | null = null;
    if ("eventId" in params.target) {
      await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ${params.target.eventId} FOR UPDATE`;
      const current = await tx.event.findUnique({
        where: { id: params.target.eventId },
        select: { capacity: true, privacyType: true, status: true, endDateTime: true, registrationClosesAt: true, registrationLeadMinutes: true, startDateTime: true, registrationMode: true, teamMaxSize: true, soloPolicy: true, eventGroupId: true, entryMode: true, walkInPlaces: true, allowChildren: true, maxChildrenPerRegistration: true, eventGroup: { select: { slug: true, isPublished: true, organisation: { select: { slug: true } } } }, page: { select: { isPublished: true } } },
      });
      if (!current) throw new RsvpTargetClosedError();
      // Events in an event group register only through the group with a pass
      // (docs/EVENT_GROUPS.md), checked under the same lock that adding an
      // event to a group takes.
      if (current.eventGroupId) throw new RegistrationRuleError(groupedEventMessage(current.eventGroup), "PASS_REQUIRED");
      if (params.enforceOpen !== false && (current.status !== EventStatus.PUBLISHED || current.page?.isPublished !== true || current.endDateTime <= new Date() || isRegistrationClosed(current))) throw new RsvpTargetClosedError();
      // A walk-in only event (docs/FEATURES.md, "On-the-spot registration")
      // takes nobody online; an organiser may still add someone by hand.
      if (params.enforceOpen !== false && !takesOnlineRegistration(current)) throw new RegistrationRuleError(WALK_IN_ONLY_REGISTRATION);
      placesEvent = { id: params.target.eventId, ...current };
      capacity = current.capacity;
      privacyType = current.privacyType;
      if (current.registrationMode === RegistrationMode.TEAM) teamEvent = current;
      // The organiser may have turned children off or lowered the limit since the form loaded.
      if (childNames.length > 0) {
        if (!current.allowChildren || current.registrationMode === RegistrationMode.TEAM) throw new RegistrationRuleError(CHILDREN_NOT_TAKEN);
        if (childNames.length > current.maxChildrenPerRegistration) throw new RegistrationRuleError(tooManyChildrenMessage(current.maxChildrenPerRegistration));
      }
    } else {
      if (childNames.length > 0) throw new RegistrationRuleError(CHILDREN_NOT_TAKEN);
      await tx.$queryRaw`
        SELECT i."id" FROM "EventSeries" s
        INNER JOIN "EventInstance" i ON i."eventSeriesId" = s."id"
        WHERE i."id" = ${params.target.eventInstanceId}
        FOR UPDATE OF s, i
      `;
      const current = await tx.eventInstance.findUnique({ where: { id: params.target.eventInstanceId }, select: { endDateTime: true, series: { select: { capacity: true, privacyType: true, status: true } } } });
      if (!current) throw new RsvpTargetClosedError();
      if (params.enforceOpen !== false && (current.series.status !== EventStatus.PUBLISHED || current.endDateTime <= new Date())) throw new RsvpTargetClosedError();
      capacity = current.series.capacity;
      privacyType = current.series.privacyType;
    }

    // One person, one registration: the other key counts too (account vs guest email).
    const existing = await findPersonRegistrationTx(tx, params.target, params.person);
    const accountHolder = params.onDuplicate === "answer-as-new" && !existing
      ? await tx.user.findFirst({ where: { email: { equals: normalizeGuestEmail(params.person.email), mode: "insensitive" } }, select: { id: true } })
      : null;
    // Newcomers queue behind anyone already waiting (decideRsvpStatus), on an
    // event with a place limit only: removing the limit lets everyone in.
    const waitlistWaiting = capacity != null && Boolean(await tx.rSVP.findFirst({ where: { ...params.target, status: RsvpStatus.WAITLISTED, ...takesCapacity }, select: { id: true } }));
    /** No registration is made. `status` is what a new registration would have got. */
    const answerDuplicate = async (status: RsvpStatus) => {
      if (params.onDuplicate === "refuse") throw new DuplicateRegistrationError();
      // One notice per address and event every 15 minutes, so repeating the
      // form is no mailer; the caller's answer is the same either way.
      const targetId = "eventId" in params.target ? params.target.eventId : params.target.eventInstanceId;
      if (!(await checkRateLimitById("registrationNotice", `${targetId}:${rateLimitSubject(params.person.email)}`))) {
        return { id: null, checkInToken: null, status, teamId: null, created: false as const, emailDelayed: ticketEmailDelayed, children: [] as Array<{ id: string; name: string; checkInToken: string }> };
      }
      if (existing) {
        // The address gets its own ticket again; a declined registration gets nothing.
        if (existing.status !== RsvpStatus.REJECTED) {
          queued(true);
          // Children in this request are not added to an existing registration; the email says so.
          await enqueueRsvpConfirmation(tx, { to: params.person.email, eventTitle: params.notification.eventTitle, status: existing.status, checkInToken: existing.checkInToken, ...(childNames.length > 0 ? { childrenNotAdded: childNames.length } : {}) });
        }
      } else {
        await enqueueRegistrationSignIn(tx, { to: params.person.email, eventTitle: params.notification.eventTitle, eventPath: params.eventPath });
        queued(true);
      }
      return { id: null, checkInToken: null, status, teamId: null, created: false as const, emailDelayed: ticketEmailDelayed, children: [] as Array<{ id: string; name: string; checkInToken: string }> };
    };
    const duplicate = Boolean(existing || accountHolder);
    // A flooded event spreads out guests' ticket emails (lib/outbox.ts). The
    // form says so; the answer is the same whether or not this address is
    // already registered, so it reveals nothing about the address.
    const ticketEmailDelayed = guestInitiated ? await guestTicketEmailDelayed(tx, params.target) : false;

    const intent = params.team;
    if (!teamEvent) {
      if (intent && intent.mode !== "solo") throw new RegistrationRuleError("This event does not use team registration.");
      const confirmedCount = await tx.rSVP.count({
        where: {
          ...params.target,
          status: RsvpStatus.CONFIRMED,
          ...takesCapacity,
        },
      });
      // Online registrations (and organisers' manual adds) never use the places held for walk-ins.
      const onlineShareFull = placesEvent ? await onlineShareFullTx(tx, placesEvent, confirmedCount) : false;
      const status = decideRsvpStatus({
        capacity,
        confirmedCount,
        privacyType,
        waitlistWaiting,
        onlineShareFull,
      });
      // Someone who may be told (signed in, or an organiser) hears that they
      // are already registered before anything about places.
      if (duplicate && params.onDuplicate === "refuse") return answerDuplicate(status);
      // A parent and their children are never split (lib/childRegistration.ts):
      // for the guest form this runs before the duplicate answer, so a guest's
      // answer is the same whether or not the address is already registered.
      if (childNames.length > 0 && capacity != null && status === RsvpStatus.CONFIRMED) {
        const left = placesEvent && holdsWalkInPlaces(placesEvent)
          ? onlinePlacesLeft(placesEvent, await countEventPlacesTx(tx, placesEvent.id)) ?? Number.POSITIVE_INFINITY
          : Math.max(0, capacity - confirmedCount);
        if (childrenShortOfPlaces(left, 1 + childNames.length)) throw new RegistrationRuleError(childrenShortOfPlacesMessage(left, childNames.length));
      }
      if (duplicate) return answerDuplicate(status);
      const rsvp = await tx.rSVP.create({
        data: { ...params.data, status, guestSelfSignUp: guestInitiated },
        select: { id: true, checkInToken: true },
      });
      // Each child: their own registration and ticket with the parent's email,
      // the same status (never split), no answers of their own (the form's
      // questions are the parent's), no email of their own and no count
      // towards the guest mail spreading (guestSelfSignUp false).
      const consentAt = new Date();
      const children = childNames.length > 0
        ? await tx.rSVP.createManyAndReturn({
            data: childNames.map((name, index) => ({
              eventId: (params.target as { eventId: string }).eventId,
              userId: null,
              guestEmail: params.person.email,
              guestName: name,
              attendeeKey: childAttendeeKey(rsvp.id, index),
              guardianRsvpId: rsvp.id,
              // Kept on the child so the link and the consent record never depend on the parent's row.
              guardianName: params.childGuardianName?.trim() || params.person.email,
              guardianEmail: params.person.email,
              guardianConsentAt: consentAt,
              guardianConsentVersion: GUARDIAN_CONSENT_VERSION,
              status,
            })),
            select: { id: true, checkInToken: true, attendeeKey: true, guestName: true },
          })
        : [];
      children.sort((a, b) => Number(a.attendeeKey.split(":").pop()) - Number(b.attendeeKey.split(":").pop()));
      // One email for the whole registration, listing every child's ticket.
      if (params.sendConfirmation !== false) await enqueueRsvpConfirmation(tx, {
        to: params.notification.to,
        eventTitle: params.notification.eventTitle,
        status,
        checkInToken: rsvp.checkInToken,
        ...(guestInitiated ? { guestInitiated } : {}),
        ...(children.length > 0 ? { children: children.map((child) => child.checkInToken) } : {}),
      });
      await params.afterCreate?.(tx, rsvp.id, children.map((child) => child.id));
      queued(params.sendConfirmation !== false);
      return {
        ...rsvp,
        status,
        teamId: null as string | null,
        created: true as const,
        emailDelayed: ticketEmailDelayed,
        children: children.map((child) => ({ id: child.id, name: child.guestName ?? "", checkInToken: child.checkInToken })),
      };
    }

    // TEAM event (docs/TEAMS.md): capacity counts units, still under the
    // Event row lock taken above, so team creation never oversells.
    const eventId = (params.target as { eventId: string }).eventId;
    let status: RsvpStatus;
    let team: { id: string; name: string } | null = null;
    let newTeamManageToken: string | null = null;
    if (!intent || intent.mode === "solo") {
      if (teamEvent.soloPolicy === SoloPolicy.TEAMS_ONLY && !params.allowSoloWithoutTeam) {
        throw new RegistrationRuleError("This event registers teams only. Create a team or join one with a team link.", "TEAM_REQUIRED");
      }
      status = decideRsvpStatus({ capacity, confirmedCount: await countConfirmedUnits(tx, eventId), privacyType, waitlistWaiting });
      if (duplicate) return answerDuplicate(status);
    } else if (intent.mode === "create") {
      const nameKey = teamNameKey(intent.name);
      const taken = await tx.team.findUnique({ where: { eventId_nameKey: { eventId, nameKey } }, select: { id: true } });
      if (taken) throw new RegistrationRuleError("That team name is already taken for this event.");
      status = decideRsvpStatus({ capacity, confirmedCount: await countConfirmedUnits(tx, eventId), privacyType, waitlistWaiting });
      if (duplicate) return answerDuplicate(status);
      const manage = generateTeamManageToken();
      team = await tx.team.create({
        data: { eventId, name: intent.name, nameKey, status, joinToken: generateTeamToken(), manageTokenHash: manage.hash },
        select: { id: true, name: true },
      });
      newTeamManageToken = manage.raw;
    } else {
      const joined = await tx.team.findFirst({
        where: { joinToken: intent.joinToken, eventId },
        select: { id: true, name: true, status: true },
      });
      if (!joined) throw new RegistrationRuleError("This team link is no longer valid. Ask your team leader for a new one.");
      if (joined.status === RsvpStatus.REJECTED) throw new RegistrationRuleError("This team can no longer be joined.");
      if (await teamEntryLockedTx(tx, { eventId, teamId: joined.id })) throw new RegistrationRuleError(TEAM_ENTRY_LOCKED);
      const size = await tx.rSVP.count({ where: { teamId: joined.id } });
      if (teamEvent.teamMaxSize == null || size >= teamEvent.teamMaxSize) throw new RegistrationRuleError("This team is already full.");
      // Joining never changes capacity: the member takes the team's status.
      status = joined.status;
      if (duplicate) return answerDuplicate(status);
      team = { id: joined.id, name: joined.name };
    }
    const rsvp = await tx.rSVP.create({
      data: { ...params.data, status, teamId: team?.id ?? null, guestSelfSignUp: guestInitiated },
      select: { id: true, checkInToken: true },
    });
    if (team && newTeamManageToken) {
      await tx.team.update({ where: { id: team.id }, data: { leaderRsvpId: rsvp.id } });
      await enqueueTeamCreated(tx, { to: params.notification.to, teamId: team.id, manageToken: newTeamManageToken, reason: "created" });
    }
    if (params.sendConfirmation !== false) await enqueueRsvpConfirmation(tx, {
      to: params.notification.to,
      eventTitle: params.notification.eventTitle,
      status,
      checkInToken: rsvp.checkInToken,
      ...(team ? { teamName: team.name } : {}),
      ...(guestInitiated ? { guestInitiated } : {}),
    });
    if (intent?.mode === "solo" && intent.seeker && teamEvent.soloPolicy === SoloPolicy.SOLO_WITH_MATCHING) {
      await tx.teamSeekerProfile.create({
        data: { rsvpId: rsvp.id, headline: intent.seeker.headline, skills: intent.seeker.skills, visible: true },
      });
    }
    await params.afterCreate?.(tx, rsvp.id, []);
    queued(params.sendConfirmation !== false || Boolean(team && newTeamManageToken));
    return { ...rsvp, status, teamId: team?.id ?? null, created: true as const, emailDelayed: ticketEmailDelayed, children: [] as Array<{ id: string; name: string; checkInToken: string }> };
  }, CAPACITY_TRANSACTION_OPTIONS).catch((error: unknown) => {
    // A burst of sign-ups queues on the event row lock; one that cannot get a
    // connection or finish in time gets a "try again", never a server error.
    if (isTransactionBusyError(error)) throw new RegistrationRuleError(REGISTRATION_BUSY_MESSAGE);
    throw error;
  });
  if (reservation.created) {
    emitWebhookEvent({ type: "registration.created", rsvpId: reservation.id });
    for (const child of reservation.children) emitWebhookEvent({ type: "registration.created", rsvpId: child.id });
  }
  return reservation;
}

async function resolveAttendeeEmail(
  userId: string | null,
  guestEmail: string | undefined,
): Promise<{ email: string } | { error: string }> {
  if (userId) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { email: true },
    });
    if (!user?.email?.trim()) {
      return {
        error:
          "Your account needs an email address to RSVP to this event. Update your profile or use the guest form.",
      };
    }
    return { email: normalizeGuestEmail(user.email) };
  }
  if (guestEmail) {
    return { email: normalizeGuestEmail(guestEmail) };
  }
  return { error: "Email is required." };
}

function optionsFromJson(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v
    .filter((x): x is string => typeof x === "string")
    .map((s) => s.trim())
    .filter(Boolean);
}

function normalizeEmailBasic(v: string) {
  return v.trim().toLowerCase();
}

function coerceFiniteNumber(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string") {
    if (v.length > ANSWER_NUMBER_TEXT_MAX) return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function coerceDate(v: unknown): Date | null {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v;
  if (typeof v === "string") {
    const s = v.trim();
    if (!s || s.length > ANSWER_DATE_TEXT_MAX) return null;
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

export function validateAndNormalizeAnswers(params: {
  fields: Array<{
    id: string;
    key: string;
    label: string;
    type: RegistrationFieldType;
    required: boolean;
    options: unknown;
    /** FieldSettings JSON (lib/registrationFields.ts); invalid values are ignored. */
    settings?: unknown;
  }>;
  answers: Record<string, unknown>;
}): { rows: Array<{
  fieldId: string;
  valueText?: string | null;
  valueBool?: boolean | null;
  valueNumber?: number | null;
  valueDate?: Date | null;
}> } | { error: string } {
  const { fields, answers } = params;

  const rows: Array<{
    fieldId: string;
    valueText?: string | null;
    valueBool?: boolean | null;
    valueNumber?: number | null;
    valueDate?: Date | null;
  }> = [];

  const settingsByKey = new Map(fields.map((f) => [f.key, parseFieldSettings(f.settings)]));
  // Questions hidden by "show only if" are skipped entirely: never required, answers dropped.
  const visible = visibleFieldKeys(
    fields.map((f) => ({ key: f.key, type: f.type, settings: settingsByKey.get(f.key) })),
    answers,
  );

  for (const f of fields) {
    if (!visible.has(f.key)) continue;
    const settings = settingsByKey.get(f.key) ?? {};
    const raw = answers[f.key];
    const hasValue = raw !== undefined && raw !== null && raw !== "";

    switch (f.type) {
      case RegistrationFieldType.TEXT:
      case RegistrationFieldType.TEXTAREA: {
        const s = typeof raw === "string" ? raw.trim() : "";
        if (f.required && !s) return { error: `${f.label} is required.` };
        if (!s) break;
        const max = Math.min(settings.maxLength ?? DEFAULT_MAX_LENGTH[f.type]!, 5_000);
        if (s.length > max) return { error: `${f.label} must be at most ${max.toLocaleString("en-GB")} characters.` };
        if (settings.minLength != null && s.length < settings.minLength) return { error: `${f.label} must be at least ${settings.minLength} characters.` };
        rows.push({ fieldId: f.id, valueText: s });
        break;
      }
      case RegistrationFieldType.EMAIL: {
        const s = typeof raw === "string" ? normalizeEmailBasic(raw) : "";
        if (f.required && !s) return { error: `${f.label} is required.` };
        if (!s) break;
        // The length is checked before the shape, so the shape check only ever sees a short value.
        if (s.length > EMAIL_ANSWER_MAX_LENGTH) return { error: `${f.label} must be at most ${EMAIL_ANSWER_MAX_LENGTH} characters.` };
        if (!isBasicEmailAddress(s)) return { error: `${f.label} must be a valid email.` };
        rows.push({ fieldId: f.id, valueText: s });
        break;
      }
      case RegistrationFieldType.PHONE: {
        // Longer than any phone number however it is spaced: refused before it is normalised.
        if (typeof raw === "string" && raw.length > ANSWER_PHONE_TEXT_MAX) return { error: `${f.label} must be a valid phone number (include country code).` };
        const s = typeof raw === "string" ? normalizeInternationalPhone(raw) : "";
        if (f.required && !s) return { error: `${f.label} is required.` };
        if (!s) break;
        if (!isValidInternationalPhone(s)) {
          return { error: phoneValidationMessage(f.label, s) };
        }
        rows.push({ fieldId: f.id, valueText: s });
        break;
      }
      case RegistrationFieldType.SELECT:
      case RegistrationFieldType.RADIO: {
        const opts = optionsFromJson(f.options);
        const s = typeof raw === "string" ? raw.trim() : "";
        if (f.required && !s) return { error: `${f.label} is required.` };
        if (!s) break;
        if (opts.length > 0 && !opts.includes(s)) {
          if (!settings.allowOther) return { error: `${f.label} must be one of the available options.` };
          if (s.length > OTHER_MAX_LENGTH) return { error: `${f.label}: keep "Other" under ${OTHER_MAX_LENGTH} characters.` };
        }
        // A choice question saved without options takes any text; keep it to the length of a choice.
        if (opts.length === 0 && s.length > OTHER_MAX_LENGTH) return { error: `${f.label} must be at most ${OTHER_MAX_LENGTH} characters.` };
        rows.push({ fieldId: f.id, valueText: s });
        break;
      }
      case RegistrationFieldType.MULTI_SELECT: {
        const opts = optionsFromJson(f.options);
        const arr =
          Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : [];
        // More values than a question can offer: refused before they are compared with the options.
        if (arr.length > ANSWER_CHOICES_MAX) return { error: `${f.label} contains an invalid option.` };
        const picked = arr.map((s) => s.trim()).filter(Boolean);
        if (f.required && picked.length === 0) {
          return { error: `${f.label} is required.` };
        }
        const unique = [...new Set(picked)];
        if (settings.maxSelections != null && unique.length > settings.maxSelections) {
          return { error: `${f.label}: choose up to ${settings.maxSelections}.` };
        }
        const others = unique.filter((s) => opts.length > 0 && !opts.includes(s));
        if (others.length > 0 && (!settings.allowOther || others.length > 1)) {
          return { error: `${f.label} contains an invalid option.` };
        }
        if (others.some((s) => s.length > OTHER_MAX_LENGTH)) return { error: `${f.label}: keep "Other" under ${OTHER_MAX_LENGTH} characters.` };
        if (opts.length === 0 && unique.some((s) => s.length > OTHER_MAX_LENGTH)) return { error: `${f.label} contains an invalid option.` };
        for (const s of unique) {
          rows.push({ fieldId: f.id, valueText: s });
        }
        break;
      }
      case RegistrationFieldType.CHECKBOX: {
        const b = typeof raw === "boolean" ? raw : raw === "on" ? true : false;
        if (f.required && !b) return { error: `${f.label} must be checked.` };
        if (hasValue) rows.push({ fieldId: f.id, valueBool: b });
        break;
      }
      case RegistrationFieldType.NUMBER: {
        if (!hasValue) {
          if (f.required) return { error: `${f.label} is required.` };
          break;
        }
        const n = coerceFiniteNumber(raw);
        if (n === null) return { error: `${f.label} must be a number.` };
        if (settings.min != null && n < settings.min) return { error: `${f.label} must be ${settings.min} or more.` };
        if (settings.max != null && n > settings.max) return { error: `${f.label} must be ${settings.max} or less.` };
        rows.push({ fieldId: f.id, valueNumber: n });
        break;
      }
      case RegistrationFieldType.DATE: {
        if (!hasValue) {
          if (f.required) return { error: `${f.label} is required.` };
          break;
        }
        const d = coerceDate(raw);
        if (!d) return { error: `${f.label} must be a valid date.` };
        const day = d.toISOString().slice(0, 10);
        if (settings.minDate && day < settings.minDate) return { error: `${f.label} can't be before ${settings.minDate}.` };
        if (settings.maxDate && day > settings.maxDate) return { error: `${f.label} can't be after ${settings.maxDate}.` };
        rows.push({ fieldId: f.id, valueDate: d });
        break;
      }
      default: {
        return { error: "Unsupported field type." };
      }
    }
  }

  return { rows };
}

/** The core's answer; public surfaces pass it through `publicRsvpResult` (lib/rsvpPublicResult.ts). */
export type RsvpCoreResult = {
  status: RsvpStatus;
  /**
   * The new registration's ticket. Null when no registration was made because
   * a signed-out guest's address is already registered or belongs to an
   * account (the address is emailed instead). Never send a guest's token to
   * the browser: see lib/rsvpPublicResult.ts.
   */
  ticketToken: string | null;
  teamId?: string | null;
  /** A guest's ticket email on a flooded event is spread out (lib/outbox.ts); the form says it may take a while. */
  emailDelayed?: boolean;
  /**
   * Children registered with the parent (docs/FEATURES.md, "Registering
   * children"), in the order given, each with their own ticket (null when no
   * registration was made, as for `ticketToken`). Absent without children.
   */
  children?: Array<{ name: string; ticketToken: string | null }>;
};

/**
 * Checks a parent's children before any lock: the event takes children, the
 * number is within its limit, the names are distinct from each other and
 * from the parent's, and the parent agreed to the consent. Returns the names,
 * or an error. The limits are checked again under the Event row lock.
 */
function checkChildren(
  event: { allowChildren: boolean; maxChildrenPerRegistration: number; registrationMode: RegistrationMode },
  children: ChildRegistration | undefined,
  parentName: string,
): { names: string[] } | { error: string } {
  const names = (children?.children ?? []).map((child) => child.name.trim());
  if (names.length === 0) return { names };
  if (!event.allowChildren || event.registrationMode === RegistrationMode.TEAM) return { error: CHILDREN_NOT_TAKEN };
  if (names.length > event.maxChildrenPerRegistration) return { error: tooManyChildrenMessage(event.maxChildrenPerRegistration) };
  const problem = childNameProblem(parentName, names);
  if (problem) return { error: problem };
  if (!children?.guardianConsent) return { error: CHILD_CONSENT_REQUIRED };
  return { names };
}

/** The parent's answers. Children get none: questions are about the person answering, and are never copied onto a child. */
function answerRowsFor(rsvpId: string, rows: ReadonlyArray<{ fieldId: string; valueText?: string | null; valueBool?: boolean | null; valueNumber?: number | null; valueDate?: Date | null }>) {
  return [rsvpId].flatMap((id) => rows.map((row) => ({
    rsvpId: id,
    fieldId: row.fieldId,
    valueText: row.valueText ?? null,
    valueBool: row.valueBool ?? null,
    valueNumber: row.valueNumber ?? null,
    valueDate: row.valueDate ?? null,
  })));
}

/**
 * Public registration (web form, `/api/rsvp`, and the mobile API). `opts.team`
 * says how to register on a TEAM event (create a team, join by link, or solo);
 * it is parsed by the caller with `teamRegistrationIntentSchema`. Omitting it
 * registers solo, which a TEAMS_ONLY event refuses with code TEAM_REQUIRED.
 *
 * A signed-out guest whose address is already registered, or belongs to an
 * account, gets the same successful answer as a new registration (with a null
 * ticket) and the address is emailed; see `reserveRsvp`'s `onDuplicate`.
 */
export async function submitRsvpCore(
  input: unknown,
  opts: {
    userId: string | null;
    team?: TeamRegistrationIntent;
    /** Web form only (`POST /api/rsvp`), parsed by the caller with `childRegistrationSchema`; the mobile API passes none. */
    children?: ChildRegistration;
    /**
     * Filled in for a signed-out guest: whether an email was queued to the
     * typed address. For the caller's per-mailbox limit only; it is not in
     * the result, so it can never reach a response.
     */
    emailReport?: { queuedEmail: boolean };
  },
): Promise<ActionResult<RsvpCoreResult>> {
  const userId = opts.userId;
  const teamIntent = opts.team;
  const childCount = opts.children?.children.length ?? 0;

  if (userId) {
    const parsed = rsvpLoggedInSchema.safeParse(input);
    if (!parsed.success) {
      return {
        ok: false,
        error: "Invalid input.",
        fieldErrors: flattenZodErrors(parsed.error),
      };
    }
    const { orgSlug, eventSlug, eventInstanceId } = parsed.data;

    const org = await prisma.organisation.findUnique({
      where: { slug: orgSlug },
    });
    if (!org) return { ok: false, error: "Event not found." };

    if (eventInstanceId) {
      if (teamIntent && teamIntent.mode !== "solo") return { ok: false, error: "This event does not use team registration." };
      if (childCount > 0) return { ok: false, error: CHILDREN_NOT_TAKEN };
      return submitInstanceRsvp({
        org,
        eventInstanceId,
        userId,
        guestEmail: null,
        name: parsed.data.name ?? null,
      });
    }

    if (!eventSlug) {
      return { ok: false, error: "Event not found." };
    }

    const event = await prisma.event.findUnique({
      where: {
        organisationId_slug: { organisationId: org.id, slug: eventSlug },
      },
      include: { page: { select: { isPublished: true } } },
    });
    if (
      !event ||
      event.status !== EventStatus.PUBLISHED ||
      event.page?.isPublished !== true ||
      event.endDateTime <= new Date() ||
      isRegistrationClosed(event)
    ) {
      return { ok: false, error: EVENT_NOT_OPEN };
    }

    const emailRes = await resolveAttendeeEmail(userId, undefined);

    if (event.privacyType === EventPrivacyType.INVITE_ONLY) {
      const ok = "email" in emailRes && await prisma.eventInvite.findUnique({
        where: {
          eventId_email: { eventId: event.id, email: emailRes.email },
        },
      });
      if (!ok) {
        // Someone who may not know the event exists gets the answer of an unknown slug.
        return {
          ok: false,
          error: (await mayKnowInviteOnlyTarget(userId, org.id, { eventId: event.id })) ? INVITE_ONLY_NOT_INVITED : EVENT_NOT_OPEN,
        };
      }
    }
    if ("error" in emailRes) return { ok: false, error: emailRes.error };

    const attendeeKey = `user:${userId}`;

    try {
      const form = await prisma.eventRegistrationForm.findUnique({
        where: { eventId: event.id },
        include: { fields: { orderBy: { sortOrder: "asc" } } },
      });
      const fields = form?.fields ?? [];

      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: { name: true },
      });
      const existingName = user?.name?.trim() ?? "";
      const submittedName =
        typeof parsed.data.name === "string" ? parsed.data.name.trim() : "";
      if (!existingName && !submittedName) {
        return { ok: false, error: "Name is required." };
      }
      if (!(submittedName ? isValidAttendeeName(submittedName) : isValidStoredAttendeeName(existingName))) {
        return { ok: false, error: "Enter a valid name." };
      }
      const kids = checkChildren(event, opts.children, submittedName || existingName);
      if ("error" in kids) return { ok: false, error: kids.error };

      const answers = parsed.data.answers ?? {};
      const validated = validateAndNormalizeAnswers({
        fields: fields.map((f) => ({
          id: f.id,
          key: f.key,
          label: f.label,
          type: f.type,
          required: f.required,
          options: f.options,
          settings: f.settings,
        })),
        answers: answers as Record<string, unknown>,
      });
      if ("error" in validated) return { ok: false, error: validated.error };

      const reservation = await reserveRsvp({
        target: { eventId: event.id },
        capacity: event.capacity,
        privacyType: event.privacyType,
        notification: { to: emailRes.email, eventTitle: event.title },
        team: teamIntent,
        person: { email: emailRes.email, userId },
        onDuplicate: "refuse",
        eventPath: `/${org.slug}/${event.slug}`,
        children: kids.names,
        childGuardianName: submittedName || existingName,
        data: {
            eventId: event.id,
            userId,
            guestEmail: null,
            attendeeKey,
          },
        afterCreate: async (tx, rsvpId) => {
          if (!existingName && submittedName) {
            await tx.user.update({
            where: { id: userId },
            data: { name: submittedName },
          });
          }
          if (validated.rows.length > 0) {
            await tx.rsvpAnswer.createMany({ data: answerRowsFor(rsvpId, validated.rows) });
          }
        },
      });

      return {
        ok: true,
        data: {
          status: reservation.status,
          ticketToken: reservation.checkInToken,
          teamId: reservation.teamId,
          ...(reservation.emailDelayed ? { emailDelayed: true } : {}),
          ...(kids.names.length > 0 ? { children: reservation.children.map((child) => ({ name: child.name, ticketToken: child.checkInToken })) } : {}),
        },
      };
    } catch (e: unknown) {
      if (isRsvpTargetClosedError(e)) return { ok: false, error: EVENT_NOT_OPEN };
      if (e instanceof RegistrationRuleError) return registrationRuleFailure(e);
      if (isUniqueViolationOn(e, "nameKey")) return { ok: false, error: "That team name is already taken for this event." };
      if (
        e instanceof DuplicateRegistrationError ||
        (typeof e === "object" &&
        e !== null &&
        "code" in e &&
        (e as { code: string }).code === "P2002")
      ) {
        // Accurate for a signed-in parent: nothing was added, children included.
        return { ok: false, error: childCount > 0 ? `${SIGNED_IN_DUPLICATE} Your children were not added: register them together with you, after cancelling your registration, or ask the organisers.` : SIGNED_IN_DUPLICATE };
      }
      console.error("[rsvp] authenticated submission failed");
      return { ok: false, error: "Could not save your RSVP." };
    }
  }

  const parsed = rsvpGuestSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: "Invalid input.",
      fieldErrors: flattenZodErrors(parsed.error),
    };
  }

  const { orgSlug, eventSlug, eventInstanceId, guestEmail } = parsed.data;
  const emailNorm = normalizeGuestEmail(guestEmail);

  const org = await prisma.organisation.findUnique({
    where: { slug: orgSlug },
  });
  if (!org) return { ok: false, error: "Event not found." };

  if (eventInstanceId) {
    if (teamIntent && teamIntent.mode !== "solo") return { ok: false, error: "This event does not use team registration." };
    if (childCount > 0) return { ok: false, error: CHILDREN_NOT_TAKEN };
    return submitInstanceRsvp({
      org,
      eventInstanceId,
      userId: null,
      guestEmail: emailNorm,
      guestName: parsed.data.name,
      emailReport: opts.emailReport,
    });
  }

  if (!eventSlug) {
    return { ok: false, error: "Event not found." };
  }

  const event = await prisma.event.findUnique({
    where: {
      organisationId_slug: { organisationId: org.id, slug: eventSlug },
    },
    include: { page: { select: { isPublished: true } } },
  });
  if (
    !event ||
    event.status !== EventStatus.PUBLISHED ||
    event.page?.isPublished !== true ||
    event.endDateTime <= new Date() ||
    isRegistrationClosed(event)
  ) {
    return { ok: false, error: EVENT_NOT_OPEN };
  }

  if (event.privacyType === EventPrivacyType.INVITE_ONLY) {
    // A guest can assert any email address. Invite-only registration therefore
    // requires an authenticated account; do not issue bearer ticket tokens
    // solely because an entered address appears on an invite list. The event
    // page is a 404 for a signed-out visitor, so the refusal is the answer of
    // an unknown slug and does not confirm that the event exists.
    return { ok: false, error: EVENT_NOT_OPEN };
  }

  const attendeeKey = `guest:${emailNorm}`;
  const kids = checkChildren(event, opts.children, parsed.data.name);
  if ("error" in kids) return { ok: false, error: kids.error };

  try {
    const form = await prisma.eventRegistrationForm.findUnique({
      where: { eventId: event.id },
      include: { fields: { orderBy: { sortOrder: "asc" } } },
    });
    const fields = form?.fields ?? [];

    const validated = validateAndNormalizeAnswers({
      fields: fields.map((f) => ({
        id: f.id,
        key: f.key,
        label: f.label,
        type: f.type,
        required: f.required,
        options: f.options,
        settings: f.settings,
      })),
      answers: parsed.data.answers as Record<string, unknown>,
    });
    if ("error" in validated) return { ok: false, error: validated.error };

    const reservation = await reserveRsvp({
      target: { eventId: event.id },
      capacity: event.capacity,
      privacyType: event.privacyType,
      notification: { to: emailNorm, eventTitle: event.title },
      team: teamIntent,
      person: { email: emailNorm, userId: null },
      onDuplicate: "answer-as-new",
      emailReport: opts.emailReport,
      eventPath: `/${org.slug}/${event.slug}`,
      children: kids.names,
      childGuardianName: parsed.data.name.trim(),
      data: {
          eventId: event.id,
          userId: null,
          guestEmail: emailNorm,
          guestName: parsed.data.name.trim(),
          attendeeKey,
        },
      afterCreate: async (tx, rsvpId) => {
        if (validated.rows.length > 0) {
          await tx.rsvpAnswer.createMany({ data: answerRowsFor(rsvpId, validated.rows) });
        }
      },
    });

    // A guest's answer never says whether children were registered: an
    // address that is already registered gets the same answer as a new one,
    // and its email says that the children were not added.
    return {
      ok: true,
      data: {
        status: reservation.status,
        ticketToken: reservation.checkInToken,
        teamId: reservation.teamId,
        ...(reservation.emailDelayed ? { emailDelayed: true } : {}),
      },
    };
  } catch (e: unknown) {
    if (isRsvpTargetClosedError(e)) return { ok: false, error: EVENT_NOT_OPEN };
    if (e instanceof RegistrationRuleError) return registrationRuleFailure(e);
    if (isUniqueViolationOn(e, "nameKey")) return { ok: false, error: "That team name is already taken for this event." };
    // A unique violation cannot come from the address here: the duplicate
    // check runs under the Event row lock. Whatever it was, the answer does
    // not say that an address is registered.
    console.error("[rsvp] guest submission failed");
    return { ok: false, error: "Could not save your RSVP." };
  }
}

/**
 * Creates a guest RSVP on behalf of an authorised event administrator. Unlike
 * the public flow, this can register someone for a draft, ended, or invite-only
 * event; capacity, waitlist, approval, duplicate, form-answer, and ticket
 * rules remain owned by the same RSVP service.
 */
export async function submitManualGuestRsvpCore(
  input: unknown,
  opts: {
    organisationId: string;
    /** Queue the confirmation email with the ticket. Default true; see `reserveRsvp`'s `sendConfirmation`. */
    sendConfirmation?: boolean;
  },
): Promise<ActionResult<{ count: number; status: RsvpStatus; rsvpId: string }>> {
  const parsed = manualRsvpSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: "Invalid input.",
      fieldErrors: flattenZodErrors(parsed.error),
    };
  }

  const event = await prisma.event.findFirst({
    where: { id: parsed.data.eventId, organisationId: opts.organisationId },
  });
  if (!event) return { ok: false, error: "Event not found." };

  const email = normalizeGuestEmail(parsed.data.guestEmail);
  const form = await prisma.eventRegistrationForm.findUnique({
    where: { eventId: event.id },
    include: { fields: { orderBy: { sortOrder: "asc" } } },
  });
  const validated = validateAndNormalizeAnswers({
    fields: (form?.fields ?? []).map((field) => ({
      id: field.id,
      key: field.key,
      label: field.label,
      type: field.type,
      required: field.required,
      options: field.options,
      settings: field.settings,
    })),
    answers: parsed.data.answers as Record<string, unknown>,
  });
  if ("error" in validated) return { ok: false, error: validated.error };

  try {
    const reservation = await reserveRsvp({
      target: { eventId: event.id },
      capacity: event.capacity,
      privacyType: event.privacyType,
      notification: { to: email, eventTitle: event.title },
      data: {
        eventId: event.id,
        userId: null,
        guestEmail: email,
        guestName: parsed.data.name.trim(),
        attendeeKey: `guest:${email}`,
      },
      enforceOpen: false,
      // Organisers may add a solo registrant even to a TEAMS_ONLY event.
      allowSoloWithoutTeam: true,
      // The organiser sees the guest list anyway, so a duplicate is refused
      // by name, also when the address holds an account registration.
      person: { email, userId: null },
      onDuplicate: "refuse",
      eventPath: "/",
      ...(opts.sendConfirmation === false ? { sendConfirmation: false } : {}),
      afterCreate: async (tx, rsvpId) => {
        if (validated.rows.length === 0) return;
        await tx.rsvpAnswer.createMany({
          data: validated.rows.map((row) => ({
            rsvpId,
            fieldId: row.fieldId,
            valueText: row.valueText ?? null,
            valueBool: row.valueBool ?? null,
            valueNumber: row.valueNumber ?? null,
            valueDate: row.valueDate ?? null,
          })),
        });
      },
    });
    if (!reservation.id) return { ok: false, error: EMAIL_DUPLICATE };
    // The organiser's dashboard may show the total; public answers never carry it.
    const count = await prisma.rSVP.count({ where: { eventId: event.id } });
    return {
      ok: true,
      data: {
        count,
        status: reservation.status,
        rsvpId: reservation.id,
      },
    };
  } catch (error: unknown) {
    if (error instanceof RegistrationRuleError) return registrationRuleFailure(error);
    if (
      error instanceof DuplicateRegistrationError ||
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as { code: string }).code === "P2002"
    ) {
      return { ok: false, error: EMAIL_DUPLICATE };
    }
    console.error("[rsvp] manual submission failed");
    return { ok: false, error: "Could not save the attendee RSVP." };
  }
}

async function submitInstanceRsvp(params: {
  org: { id: string; slug: string };
  eventInstanceId: string;
  userId: string | null;
  guestEmail: string | null;
  guestName?: string | null;
  name?: string | null;
  emailReport?: { queuedEmail: boolean };
}): Promise<ActionResult<RsvpCoreResult>> {
  const { org, eventInstanceId, userId } = params;

  const instance = await prisma.eventInstance.findFirst({
    where: { id: eventInstanceId },
    include: {
      series: true,
    },
  });
  if (!instance || instance.series.organisationId !== org.id) {
    return { ok: false, error: "Event not found." };
  }

  if (
    instance.series.status !== EventStatus.PUBLISHED ||
    instance.endDateTime <= new Date()
  ) {
    return { ok: false, error: EVENT_NOT_OPEN };
  }

  const series = instance.series;
  const emailRes = userId
    ? await resolveAttendeeEmail(userId, undefined)
    : { email: params.guestEmail! };

  if (series.privacyType === EventPrivacyType.INVITE_ONLY) {
    // A guest is never invited (see the one-off event path above).
    const ok = userId && "email" in emailRes && await prisma.seriesInvite.findUnique({
      where: {
        eventSeriesId_email: {
          eventSeriesId: series.id,
          email: emailRes.email,
        },
      },
    });
    if (!ok) {
      // As for a one-off event: without an invitation, only someone who already
      // sees the series in their dashboard is told why. Everyone else gets the
      // answer of an unknown series date.
      return {
        ok: false,
        error: (await mayKnowInviteOnlyTarget(userId, org.id, { eventSeriesId: series.id })) ? INVITE_ONLY_NOT_INVITED : EVENT_NOT_FOUND,
      };
    }
  }
  if ("error" in emailRes) return { ok: false, error: emailRes.error };

  const attendeeKey = userId
    ? `user:${userId}`
    : `guest:${emailRes.email}`;

  try {
    let reservation: Awaited<ReturnType<typeof reserveRsvp>>;
    if (userId) {
      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: { name: true },
      });
      const existingName = user?.name?.trim() ?? "";
      const submittedName = params.name?.trim() ?? "";
      if (!existingName && !submittedName) {
        return { ok: false, error: "Name is required." };
      }
      if (!(submittedName ? isValidAttendeeName(submittedName) : isValidStoredAttendeeName(existingName))) {
        return { ok: false, error: "Enter a valid name." };
      }

      reservation = await reserveRsvp({
        target: { eventInstanceId: instance.id },
        capacity: series.capacity,
        privacyType: series.privacyType,
        notification: { to: emailRes.email, eventTitle: series.title },
        person: { email: emailRes.email, userId },
        onDuplicate: "refuse",
        eventPath: `/${org.slug}/i/${instance.id}`,
        data: {
            eventInstanceId: instance.id,
            userId,
            guestEmail: null,
            attendeeKey,
          },
        afterCreate: async (tx) => {
          if (!existingName && submittedName) {
            await tx.user.update({
            where: { id: userId },
            data: { name: submittedName },
          });
          }
        },
      });
    } else {
      const guestName = params.guestName?.trim() ?? "";
      if (!guestName) return { ok: false, error: "Name is required." };
      if (!isValidAttendeeName(guestName)) {
        return { ok: false, error: "Enter a valid name." };
      }
      reservation = await reserveRsvp({
        target: { eventInstanceId: instance.id },
        capacity: series.capacity,
        privacyType: series.privacyType,
        notification: { to: emailRes.email, eventTitle: series.title },
        person: { email: emailRes.email, userId: null },
        onDuplicate: "answer-as-new",
        emailReport: params.emailReport,
        eventPath: `/${org.slug}/i/${instance.id}`,
        data: {
          eventInstanceId: instance.id,
          userId: null,
          guestEmail: emailRes.email,
          guestName,
          attendeeKey,
        },
      });
    }

    return {
      ok: true,
      data: { status: reservation.status, ticketToken: reservation.checkInToken, ...(reservation.emailDelayed ? { emailDelayed: true } : {}) },
    };
  } catch (e: unknown) {
    if (isRsvpTargetClosedError(e)) return { ok: false, error: EVENT_NOT_OPEN };
    if (e instanceof RegistrationRuleError) return registrationRuleFailure(e);
    // Only a signed-in caller is told about their own registration; a guest's
    // address is checked under the lock and answered as new (reserveRsvp).
    if (
      userId && (
        e instanceof DuplicateRegistrationError ||
        (typeof e === "object" &&
        e !== null &&
        "code" in e &&
        (e as { code: string }).code === "P2002"))
    ) {
      return { ok: false, error: SIGNED_IN_DUPLICATE };
    }
    console.error("[rsvp] occurrence submission failed");
    return { ok: false, error: "Could not save your RSVP." };
  }
}
