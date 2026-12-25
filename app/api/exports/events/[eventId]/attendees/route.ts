import { EventPermission, type Prisma } from "@prisma/client";
import { auth } from "@/lib/auth";
import { recordAuditEvent } from "@/lib/audit";
import { csvStreamResponse, exportFilename, exportFilterNames, exportNotFound } from "@/lib/csvExport";
import { prisma } from "@/lib/db";
import { getMembership, hasOrgPermission } from "@/lib/permissions";
import { getRequestOrigin } from "@/lib/publicUrl";
import { attendanceCsvCells, attendeeBaseWhere, attendeeCheckInDay, attendeeStatusWhere, parseAttendeeViewSearchParams, type AttendeeListView } from "@/lib/attendeeListQuery";
import { checkInDayFromDbDate, eventCheckInDays } from "@/lib/checkInDays";
import { zonedIsoWithOffset } from "@/lib/timeZone";
import { passDetailsSelect, passGroupAnswers, type PassDetails } from "@/lib/eventDashboard/attendees";
import { normaliseEmailAddress } from "@/lib/email/emailKey";
import { optedOutAddresses } from "@/lib/email/preferences";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const EXPORT_BATCH_SIZE = 500;

/*
 * The attendee CSV. Without query parameters it holds every registration of
 * the event (the check-in desk's "Export attendance" and the unfiltered
 * Guests · People list). Guests · People's "Export CSV" adds the list's
 * current filters (`status`, `kind`, `team`, `attendance`, `q`, parsed
 * exactly as the list's own query by lib/attendeeListQuery.ts), so the file
 * holds every matching registration, not only the rows loaded in the
 * browser. Same columns either way; any malformed parameter is the same
 * empty 404 as a denial. The attendance confirmation columns come last so
 * existing columns keep their positions.
 *
 * "Unsubscribed from event emails" is the very last column: "Yes" when the
 * guest's address opted out of this event's emails or all of the
 * organisation's (docs/EMAIL_PREFERENCES.md), empty otherwise. Never a token.
 */

function isFiltered(view: AttendeeListView) {
  return view.status !== "all" || view.kind !== "all" || view.team !== "all" || view.attendance !== "all" || Boolean(view.query) || Boolean(view.day) || Boolean(view.answer);
}

/**
 * Events in an event group (docs/EVENT_GROUPS.md): pass holder, booking
 * contact and guardian columns, then one column per group question, then
 * "Walk-in" (Yes for someone added at the door), last so existing columns
 * keep their positions. Empty pass cells for registrations without a pass.
 */
const PASS_COLUMNS = ["Pass holder", "Booking contact", "Booking contact email", "Minor", "Parent or guardian", "Guardian phone"];

function passCells(pass: PassDetails | null | undefined, name: string, groupFields: ReadonlyArray<{ id: string }>) {
  if (!pass) return [...PASS_COLUMNS.map(() => ""), ...groupFields.map(() => "")];
  const answers = new Map(passGroupAnswers(pass).map((answer) => [answer.fieldId, answer.value]));
  return [
    name,
    pass.booking.contactName,
    pass.booking.contactEmail,
    // "Removed" after the organiser removed personal details, not a false "No".
    pass.booking.dataRemovedAt ? "Removed" : pass.isMinor ? "Yes" : "No",
    pass.guardianName ?? "",
    pass.guardianPhone ?? "",
    ...groupFields.map((field) => answers.get(field.id) ?? ""),
  ];
}

/** A child's age from their pass, kept apart from PASS_COLUMNS so existing columns keep their positions. */
function ageCell(pass: PassDetails | null | undefined) {
  if (!pass || pass.age == null) return "";
  return pass.booking.dataRemovedAt ? "Removed" : String(pass.age);
}

/** The guardian consent a parent gave for a child: time and wording version. */
function consentCell(at: Date | null | undefined, version: string | null | undefined): string {
  return at ? `${at.toISOString()}${version ? ` (version ${version})` : ""}` : "";
}

/**
 * "Child of", "Parent email" and "Guardian consent" for a child a parent
 * registered, from the snapshot kept on the child's own row (so they stay
 * even if the parent's row is removed); empty for everyone else.
 */
function childCells(rsvp: { attendeeKey: string; guardianName: string | null; guardianEmail: string | null; guardianConsentAt: Date | null; guardianConsentVersion: string | null }) {
  if (!rsvp.attendeeKey.startsWith("child:")) return ["", "", ""];
  return [rsvp.guardianName ?? "", rsvp.guardianEmail ?? "", consentCell(rsvp.guardianConsentAt, rsvp.guardianConsentVersion)];
}

/** A group child's (or minor's) guardian consent, given once per booking; kept apart so existing columns keep their positions. */
function passConsentCell(pass: PassDetails | null | undefined) {
  if (!pass || !pass.isMinor) return "";
  return pass.booking.dataRemovedAt ? "Removed" : consentCell(pass.booking.guardianConsentAt, pass.booking.consentTextVersion);
}

/** "Check-in: Day 2 (2027-03-07)": one column per event day for per-day check-in events (docs/DAILY_CHECK_IN.md). */
function dayColumnHeader(day: { number: number; date: string }) {
  return `Check-in: Day ${day.number} (${day.date})`;
}

/**
 * "Check-in: Lunch" per custom list. A list whose name would repeat a day
 * column ("Check-in: Day 2 (2027-03-07)") is marked "(list)" so each column
 * keeps a distinct header; other headers are unchanged. Session lists
 * (docs/SESSION_CHECK_IN.md) come after the custom lists as "Session: Keynote";
 * session titles can repeat, so a repeated session header gets " (2)", " (3)".
 */
function listColumnHeaders(lists: ReadonlyArray<{ name: string; archived: boolean; sessionId?: string | null }>, days: ReadonlyArray<{ number: number; date: string }>) {
  const dayHeaders = new Set(days.map(dayColumnHeader));
  const used = new Set<string>();
  return lists.map((list) => {
    if (list.sessionId) {
      const base = `Session: ${list.name}${list.archived ? " (not tracked)" : ""}`;
      let header = base;
      for (let n = 2; used.has(header); n += 1) header = `${base} (${n})`;
      used.add(header);
      return header;
    }
    const header = `Check-in: ${list.name}${list.archived ? " (archived)" : ""}`;
    const unique = dayHeaders.has(header) ? `${header} (list)` : header;
    used.add(unique);
    return unique;
  });
}

function answerValue(answer: { valueText: string | null; valueBool: boolean | null; valueNumber: number | null; valueDate: Date | null }) {
  return answer.valueText
    ?? (answer.valueBool == null ? null : answer.valueBool ? "Yes" : "No")
    ?? (answer.valueNumber == null ? null : String(answer.valueNumber))
    ?? answer.valueDate?.toISOString().slice(0, 10)
    ?? "";
}

/** Team name and role for one registration; solo registrants get an empty team and "Solo". */
function teamCells(rsvp: { id: string; team?: { name: string; leaderRsvpId: string | null } | null }) {
  if (!rsvp.team) return ["", "Solo"];
  return [rsvp.team.name, rsvp.team.leaderRsvpId === rsvp.id ? "Leader" : "Member"];
}

type RouteContext = { params: Promise<{ eventId: string }> };

export async function GET(request: Request, context: RouteContext) {
  const session = await auth();
  if (!session?.user?.id) return exportNotFound();

  const { eventId } = await context.params;
  if (!eventId || eventId.length > 128) return exportNotFound();
  const view = parseAttendeeViewSearchParams(new URL(request.url).searchParams);
  if (!view) return exportNotFound();
  const event = await prisma.event.findUnique({
    where: { id: eventId },
    select: {
      id: true,
      title: true,
      organisationId: true,
      registrationMode: true,
      dailyCheckIn: true,
      startDateTime: true,
      endDateTime: true,
      timezone: true,
      checkInDayStartMinute: true,
      allowChildren: true,
      eventGroup: { select: { organisationId: true, fields: { select: { id: true, label: true }, orderBy: { sortOrder: "asc" } } } },
      registrationForm: {
        select: { fields: { select: { id: true, label: true }, orderBy: { sortOrder: "asc" } } },
      },
      // One column per custom check-in list, after the registration answers,
      // so existing columns keep their positions.
      checkInLists: {
        select: { id: true, name: true, archived: true, sessionId: true, session: { select: { startDateTime: true } } },
        orderBy: [{ archived: "asc" }, { sortOrder: "asc" }, { createdAt: "asc" }],
      },
    },
  });
  if (!event) return exportNotFound();

  // `exports.attendees` (owners, admins, a custom role with it), or anyone (member or not)
  // holding the exact MANAGE_REGISTRATIONS grant on this event, as in lib/eventDashboard/capabilities.ts.
  const membership = await getMembership(session.user.id, event.organisationId);
  const mayExport = hasOrgPermission(membership, "exports.attendees");
  const collaborator = mayExport ? null : await prisma.eventCollaborator.findFirst({
    where: { eventId: event.id, userId: session.user.id, permissions: { has: EventPermission.MANAGE_REGISTRATIONS } },
    select: { id: true },
  });
  if (!mayExport && !collaborator) return exportNotFound();

  const fields = event.registrationForm?.fields ?? [];
  // Grouped events: pass and group-question columns (the group is always in the event's organisation).
  const groupFields = event.eventGroup && event.eventGroup.organisationId === event.organisationId ? event.eventGroup.fields : null;
  // TEAM events add Team and Team role columns (docs/TEAMS.md); other exports keep their columns.
  const teamColumns = event.registrationMode === "TEAM";
  // Custom lists in their own order, then session lists in programme order.
  const lists = [
    ...event.checkInLists.filter((list) => !list.sessionId),
    ...event.checkInLists.filter((list) => list.sessionId).sort((a, b) => (a.session?.startDateTime.getTime() ?? 0) - (b.session?.startDateTime.getTime() ?? 0) || a.id.localeCompare(b.id)),
  ];
  // Single events where parents register children (docs/FEATURES.md,
  // "Registering children"): the parent's name and email, last, so existing
  // columns keep their positions. Grouped events show children through their passes.
  const childColumns = !groupFields && (event.allowChildren || (await prisma.rSVP.findFirst({ where: { eventId: event.id, attendeeKey: { startsWith: "child:" } }, select: { id: true } })) != null);
  // Per-day check-in events: one column per day, after the answers and before the lists.
  const days = event.dailyCheckIn ? eventCheckInDays(event) : [];
  const filterDay = attendeeCheckInDay(view.day, event.dailyCheckIn ? days.map((day) => day.date) : null);
  const origin = await getRequestOrigin();
  // "Not asked" only once someone at this event has been asked, as in Guests · People.
  const attendanceAsked = (await prisma.attendanceCheck.findFirst({ where: { eventId: event.id }, select: { id: true } })) != null;
  // Unfiltered: every registration, as before. Filtered: the People list's
  // own conditions, with the organisation re-checked in the same query.
  const where: Prisma.RSVPWhereInput = isFiltered(view)
    ? { AND: [attendeeBaseWhere({ kind: "event", eventId: event.id, organisationId: event.organisationId }, view, { teamMode: teamColumns }), attendeeStatusWhere(view.status, filterDay)] }
    : { eventId: event.id };
  await recordAuditEvent({
    action: "ATTENDEE_LIST_EXPORTED",
    actorUserId: session.user.id,
    organisationId: event.organisationId,
    targetType: "Event",
    targetId: event.id,
    // Filter names only; the search text can contain personal data.
    metadata: {
      surface: "people",
      filters: exportFilterNames({ status: view.status !== "all", kind: view.kind !== "all", team: teamColumns && view.team !== "all", attendance: view.attendance !== "all", answer: Boolean(view.answer), search: Boolean(view.query) }),
    },
  });

  return csvStreamResponse({
    header: ["Name", "Email", "Status", ...(teamColumns ? ["Team", "Team role"] : []), "Registration Date", "Checked In At", "Ticket URL", ...fields.map((field) => field.label), ...days.map(dayColumnHeader), ...listColumnHeaders(lists, days), "Attendance confirmation", "Attendance note", ...(groupFields ? [...PASS_COLUMNS, ...groupFields.map((field) => field.label), "Walk-in", "Age", "Guardian consent"] : []), ...(childColumns ? ["Child of", "Parent email", "Guardian consent"] : []), "Unsubscribed from event emails"],
    filename: exportFilename("attendees", event.title),
    errorMessage: "Unable to export attendee list.",
    batches: async function* () {
      let cursor: string | undefined;

      while (true) {
        const rsvps = await prisma.rSVP.findMany({
          where,
          orderBy: { id: "asc" },
          take: EXPORT_BATCH_SIZE,
          ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
          include: {
            user: { select: { name: true, email: true } },
            answers: { select: { fieldId: true, valueText: true, valueBool: true, valueNumber: true, valueDate: true } },
            team: { select: { name: true, leaderRsvpId: true } },
            checkInListRecords: { select: { listId: true, checkedInAt: true } },
            ...(days.length ? { dayCheckIns: { select: { day: true, checkedInAt: true } } } : {}),
            // The reply and note only; the check's token hash is never read.
            attendanceCheck: { select: { response: true, note: true } },
            ...(groupFields ? { pass: { select: passDetailsSelect } } : {}),
          },
        });
        if (!rsvps.length) break;
        const unsubscribed = await optedOutAddresses(prisma, {
          organisationId: event.organisationId,
          eventId: event.id,
          category: "event_messages",
          addresses: rsvps.map((rsvp) => rsvp.user?.email ?? rsvp.guestEmail ?? "").filter(Boolean),
        });

        const rows = rsvps.map((rsvp) => {
          const answers = new Map(rsvp.answers.map((answer) => [answer.fieldId, answerValue(answer)]));
          const listCheckIns = new Map(rsvp.checkInListRecords.map((record) => [record.listId, record.checkedInAt.toISOString()]));
          const dayCheckIns = new Map(((rsvp as { dayCheckIns?: Array<{ day: Date; checkedInAt: Date }> }).dayCheckIns ?? []).map((row) => [checkInDayFromDbDate(row.day), zonedIsoWithOffset(row.checkedInAt, event.timezone)]));
          return [
            rsvp.user?.name ?? rsvp.guestName ?? "",
            rsvp.user?.email ?? rsvp.guestEmail ?? "",
            rsvp.status,
            ...(teamColumns ? teamCells(rsvp) : []),
            rsvp.createdAt.toISOString(),
            rsvp.checkedInAt?.toISOString() ?? "",
            `${origin}/ticket/${rsvp.checkInToken}`,
            ...fields.map((field) => answers.get(field.id) ?? ""),
            ...days.map((day) => dayCheckIns.get(day.date) ?? ""),
            ...lists.map((list) => listCheckIns.get(list.id) ?? ""),
            ...attendanceCsvCells(rsvp, { showNotAsked: attendanceAsked }),
            ...(groupFields ? [...passCells((rsvp as { pass?: PassDetails | null }).pass, rsvp.guestName ?? "", groupFields), rsvp.isWalkIn ? "Yes" : "No", ageCell((rsvp as { pass?: PassDetails | null }).pass), passConsentCell((rsvp as { pass?: PassDetails | null }).pass)] : []),
            ...(childColumns ? childCells(rsvp) : []),
            unsubscribed.has(normaliseEmailAddress(rsvp.user?.email ?? rsvp.guestEmail ?? "")) ? "Yes" : "",
          ];
        });
        yield rows;
        cursor = rsvps.at(-1)?.id;
      }
    },
  });
}
