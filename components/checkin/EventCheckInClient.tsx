"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, useTransition } from "react";
import type { RsvpStatus } from "@prisma/client";
import { useRouter } from "next/navigation";
import { BadgeCheck, Check, CloudCheck, CloudOff, Download, Info, Printer, RefreshCw, Search, UserPlus, Users, X } from "lucide-react";
import { Button, IconButton } from "@/components/ui/button";
import { Switch } from "@/components/ui/choice";
import { Callout, Chip, ProgressBar, type ChipTone } from "@/components/ui/display";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { Input, Textarea } from "@/components/ui/field";
import { Tooltip } from "@/components/ui/menu";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { useLoadMoreFocus } from "@/components/ui/use-load-more-focus";
import { cn } from "@/lib/cn";
import { ATTENDANCE_STATE_LABELS, type AttendanceState } from "@/lib/attendanceCheck";
import { DotFace } from "@/components/brand/DotFace";
import { MainEntryNote } from "@/components/checkin/MainEntryNote";
import { MAIN_ENTRY_NOTE_TEXT } from "@/lib/mainEntryNoteRules";
import {
  checkInBooking,
  checkInByRsvpId,
  downloadOfflineCheckInRoster,
  lookupAttendeesForCheckIn,
  previewCheckInByRsvpId,
  previewCheckInByToken,
  previewWalkIn,
  admitWalkIn,
  fastScan,
  syncOfflineCheckIns,
  loadRecentCheckIns,
  undoCheckIn,
  type CheckInPreviewData,
  type BookingCheckInData,
  type CheckInResultData,
  type LookupRow,
  type WalkInPreviewData,
  type WalkInResultData,
} from "@/app/actions/checkin";
import { gateCheckInForStatus, OFFLINE_SYNC_RATE_LIMITED, parseCheckInPayload } from "@/lib/checkIn";
import {
  getOfflineRoster,
  hashOfflineCode,
  matchOfflineAttendee,
  offlineBadgeQr,
  purgeExpiredOfflineRosters,
  OFFLINE_ROSTER_VERSION,
  getPendingOfflineCheckIns,
  queueOfflineCheckIn,
  removeOfflineRoster,
  removeQueuedOfflineCheckIns,
  saveOfflineRoster,
  completedOfflineQueueIds,
  offlineSyncAttentionMessage,
  isQueuedOffline,
  markOfflineCheckIn,
  offlineCheckedInAt,
  offlineBookingCompanions,
  offlineRosterDay,
  offlineRosterNeedsRefresh,
  planOfflineBookingCheckIn,
  offlineSyncEntries,
  type OfflineAttendee,
  type OfflineRoster,
} from "@/lib/offline-checkin.client";
import { useToast } from "@/components/feedback/ToastProvider";
import { CheckInQrScanner } from "@/components/checkin/CheckInQrScanner";
import { IdCardPrintDialog } from "@/components/checkin/IdCardPrintDialog";
import type { SharedBadgeDesign } from "@/lib/badgeDesign";
import { shouldRefreshCheckIn } from "@/lib/checkInRefresh";
import { appendRecentPage, mergeRecentFirstPage, type RecentList } from "@/lib/checkInRecentMerge";
import { InstallCheckInAppButton } from "@/components/checkin/InstallCheckInAppButton";
import { playSuccessFeedback } from "@/components/checkin/checkInFeedback";
import { CheckInDayPicker } from "@/components/checkin/CheckInDayPicker";
import type { CheckInDay } from "@/lib/checkInDays";
import { checkInDayHeading } from "@/lib/checkInDayPicker";
import { placesTakenLabel } from "@/lib/walkInRules";
import { FastScanStatus, type FastScanResult } from "@/components/checkin/FastScanStatus";
import { AddWalkInDialog, type AddWalkInAnswer, type AddWalkInPerson } from "@/components/checkin/AddWalkInDialog";
import type { RegistrationFieldDefinition } from "@/components/rsvp/registrationTypes";
import { addWalkIn } from "@/app/actions/walk-in";
import {
  FAST_SCAN_RESULT_MS,
  FAST_SCAN_SOUND_STORAGE_KEY,
  FAST_SCAN_STORAGE_KEY,
  canUndoFastScan,
  createRepeatFilter,
  fastScanOutcome,
  playFastScanFeedback,
  unlockFastScanAudio,
} from "@/components/checkin/fastScan";

/** Shown when the PIN station has no ticket code to print for a guest found by search. */
/** Offline check-ins sent per sync call; each counts against the operator's check-in rate limit. */
const OFFLINE_SYNC_BATCH = 200;
const STATION_NO_BADGE_HINT = "ID cards print only for guests whose ticket was scanned. Scan their ticket QR to print one.";

export type CheckInRecentRow = {
  rsvpId: string;
  displayName: string;
  email: string | null;
  checkedInAt: string;
  /** Station mode: whether the door station may undo this check-in; Undo is hidden otherwise. */
  stationMayUndo?: boolean;
};
type StationResponse =
  | { ok: true; data: CheckInPreviewData & CheckInResultData & Partial<WalkInResultData> & { rows: LookupRow[]; walkInRemoved?: boolean } }
  | { ok: false; error: string; needsForce?: boolean; code?: string };

/** The walk-in confirm dialog (docs/EVENT_GROUPS.md, "Walk-in entry"): the scanned input and what adding them would do. */
type WalkInDialog = { rawInput: string; preview: WalkInPreviewData };

/** The heading of a check-in result. */
function resultHeading(result: { kind?: "success" | "already"; walkIn?: WalkInResultData["walkIn"] }): string {
  if (result.kind === "already") return "Already checked in";
  if (result.walkIn === "added") return "Added and checked in";
  if (result.walkIn === "promoted") return "Confirmed from the waitlist and checked in";
  return "Checked in";
}

function DetailRows({ rows }: { rows: Array<{ key: string; label: string; value: string }> }) {
  if (rows.length === 0) return null;
  return (
    <dl className="m-0 flex flex-col gap-0.5 pt-1">
      {rows.map((detail) => (
        <div key={detail.key} className="flex flex-wrap items-baseline gap-1.5 text-sm">
          <dt className="opacity-75">{detail.label}:</dt>
          <dd className="m-0 font-semibold">{detail.value}</dd>
        </div>
      ))}
    </dl>
  );
}

function CheckInDetailsList({ details }: { details: CheckInResultData["checkInDetails"] }) {
  return <DetailRows rows={details.map((detail) => ({ key: detail.label, label: detail.label, value: detail.value }))} />;
}

function RegistrationDetailsList({ details }: { details: CheckInResultData["registrationDetails"] }) {
  return <DetailRows rows={details.map((detail) => ({ key: detail.key, label: detail.label, value: detail.value }))} />;
}

const statusChips: Record<string, { label: string; tone: ChipTone }> = {
  CONFIRMED: { label: "Confirmed", tone: "success" },
  WAITLISTED: { label: "Waitlisted", tone: "warning" },
  PENDING_APPROVAL: { label: "Pending approval", tone: "warning" },
  REJECTED: { label: "Rejected", tone: "danger" },
  CANCELLED: { label: "Cancelled", tone: "neutral" },
};

/** A crew ticket (docs/CREW.md). `isCrew` is optional on check-in results, so older payloads show nothing. */
function isCrewTicket(data: object): boolean {
  return "isCrew" in data && data.isCrew === true;
}

function CrewChip({ data }: { data: object }) {
  return isCrewTicket(data) ? <Chip size="sm" tone="accent" icon={<BadgeCheck />}>Crew</Chip> : null;
}

function StatusChip({ status }: { status: string }) {
  const chip = statusChips[status] ?? { label: status, tone: "neutral" as ChipTone };
  return <Chip size="sm" tone={chip.tone}>{chip.label}</Chip>;
}

const attendanceTones: Record<AttendanceState, ChipTone> = {
  coming: "success",
  notComing: "danger",
  noReply: "warning",
  notAsked: "outline",
};

/** The guest's attendance confirmation reply, when they were asked. */
function AttendanceChip({ state }: { state: AttendanceState | null | undefined }) {
  if (!state) return null;
  return (
    <Chip size="sm" tone={attendanceTones[state]}>
      <span className="sr-only">Attendance confirmation: </span>
      {ATTENDANCE_STATE_LABELS[state]}
    </Chip>
  );
}

/** Render a stable server/client value first, then adapt to the device locale. */
function CheckInTimestamp({ value }: { value: string }) {
  const isClient = useSyncExternalStore(() => () => {}, () => true, () => false);
  return <>{isClient ? new Date(value).toLocaleString() : `${value.slice(0, 16).replace("T", " ")} UTC`}</>;
}

export function EventCheckInClient(props: {
  organisationSlug: string;
  organisationName: string;
  organisationLogoUrl: string | null;
  eventId: string;
  eventTitle: string;
  /** A PIN-authorised public station. It is deliberately online-only. */
  stationMode?: boolean;
  eventSlug?: string;
  registrationFields: Array<{ key: string; label: string }>;
  /** TEAM event: team names on badges ({{team}} and the Team line). */
  teamEvent?: boolean;
  /** For events with per-day check-in, `checkedIn` counts the selected day and `checkedInAnyDay` everyone who came in on any day. */
  stats: { confirmed: number; checkedIn: number; checkedInAnyDay?: number };
  /**
   * Events with per-day check-in (docs/DAILY_CHECK_IN.md): the day this desk
   * or station works on. The desk can pick another day; the station can't.
   */
  checkInDay?: CheckInDay | null;
  /** Desk only: every event day, for the picker. */
  checkInDays?: CheckInDay[];
  /** Today's event day (`YYYY-MM-DD`), to warn when the desk is on another day. */
  todayCheckInDate?: string;
  /** Desk only: the day came from the URL rather than defaulting to today. */
  dayFromUrl?: boolean;
  /** The newest page of check-ins (server-rendered on every refresh). */
  recent: CheckInRecentRow[];
  /** Cursor for the next, older page ("Load more"), or null when that was all. */
  recentNextCursor: string | null;
  /** The full attendee CSV, for operators allowed to export it; null hides the download. */
  attendeeExportHref: string | null;
  /**
   * Walk-in entry (docs/EVENT_GROUPS.md): this desk or station may add pass
   * holders who aren't registered, and whether it may add them past capacity
   * (desk: registration managers only; station: its own setting). Absent:
   * a scan never adds anyone. The server decides again on every scan.
   */
  walkIns?: { canOverride: boolean } | null;
  /**
   * Add walk-in (docs/FEATURES.md, "On-the-spot registration"): an individual
   * event outside a group that takes walk-ins, at a desk or a station allowed
   * to add them. `questions` are the ones marked Ask at the door; `canOverride`
   * offers Add over capacity (desk: registration managers; station: its own
   * setting). Absent: no Add walk-in button. The server decides again.
   */
  standaloneWalkIns?: { canOverride: boolean; questions: RegistrationFieldDefinition[] } | null;
  /** Station only: whether this door station may check in waitlisted guests (the organiser's station override switch). */
  stationCanOverride?: boolean;
  /** The event's capacity, for the fast scan count ("18 of 20") at events that take walk-ins. */
  capacity?: number | null;
  /** The event's shared badge design (docs/FEATURES.md, "Badge printing"), or null when none is saved. */
  sharedBadgeDesign?: SharedBadgeDesign | null;
  /** The signed-in desk may save the shared badge design; the PIN station only reads it. */
  canSaveBadgeDesign?: boolean;
  /** Desk only: the Print badges page (bulk badge printing); absent at the PIN station. */
  badgePrintHref?: string | null;
}) {
  const { organisationSlug, organisationName, organisationLogoUrl, eventId, eventTitle, registrationFields, stats, recent, recentNextCursor, attendeeExportHref, stationMode = false, eventSlug, teamEvent = false, checkInDay = null, checkInDays = [], todayCheckInDate, dayFromUrl = false, walkIns = null, standaloneWalkIns = null, capacity = null, stationCanOverride = false, sharedBadgeDesign = null, canSaveBadgeDesign = false, badgePrintHref = null } = props;
  const showOverride = !stationMode || stationCanOverride;
  // The desk sends its chosen day with every action; the station never does
  // (the server picks today), and other events send nothing.
  const selectedDate = !stationMode && checkInDay ? checkInDay.date : null;
  const dayInput = useMemo(() => (selectedDate ? { day: selectedDate } : {}), [selectedDate]);
  // Offline scans count for the day the desk picked, or else the roster's
  // own today (the page itself may be a cached render from another day).
  const offlineDayFor = useCallback(
    (roster: OfflineRoster | null | undefined): CheckInDay | null =>
      (dayFromUrl && checkInDay ? checkInDay : null) ?? (roster ? offlineRosterDay(roster) : null) ?? (stationMode ? null : checkInDay),
    [checkInDay, dayFromUrl, stationMode],
  );
  const router = useRouter();
  const { showToast } = useToast();
  const [pending, startTransition] = useTransition();

  const [manual, setManual] = useState("");
  const [override, setOverride] = useState(false);
  const [lastResult, setLastResult] = useState<
    | (CheckInResultData & { kind?: "success" | "already"; walkIn?: WalkInResultData["walkIn"] })
    | null
  >(null);
  const [walkInDialog, setWalkInDialog] = useState<WalkInDialog | null>(null);
  const [addWalkInOpen, setAddWalkInOpen] = useState(false);
  const [lookupQuery, setLookupQuery] = useState("");
  const [lookupRows, setLookupRows] = useState<LookupRow[]>([]);
  const [scanPreview, setScanPreview] = useState<CheckInPreviewData | null>(null);
  const [scanOpen, setScanOpen] = useState(false);
  const [scanIsOffline, setScanIsOffline] = useState(false);
  /**
   * The PIN station's "Check in all" sends the code it scanned, never an RSVP
   * id (docs/SECURITY.md): the scanned or typed input behind the open preview,
   * or null for a guest found by search.
   */
  const [scanRawInput, setScanRawInput] = useState<string | null>(null);
  const offlineBookingBusy = useRef(false);
  const [offlineRoster, setOfflineRoster] = useState<OfflineRoster | null>(null);
  const [queuedCount, setQueuedCount] = useState(0);
  const [isOnline, setIsOnline] = useState(true);
  const [idCardOpen, setIdCardOpen] = useState(false);
  const [idCardAttendee, setIdCardAttendee] = useState<CheckInResultData | null>(null);
  const [idCardPrintingEnabled, setIdCardPrintingEnabled] = useState(false);
  const [detailsAttendee, setDetailsAttendee] = useState<CheckInPreviewData | null>(null);
  const confirmRef = useRef<HTMLButtonElement | null>(null);
  const stationRequest = useCallback(async (action: string, payload: Record<string, unknown>): Promise<StationResponse> => {
    const response = await fetch("/api/check-in/station", { method: "POST", headers: { "Content-Type": "application/json" }, credentials: "same-origin", body: JSON.stringify({ organisationSlug, eventSlug, action, ...payload }) });
    const result = await response.json() as StationResponse;
    return result;
  }, [eventSlug, organisationSlug]);

  const showIdCard = useCallback((attendee: CheckInResultData) => {
    // The PIN station prints a card only for a guest whose ticket it scanned
    // (lib/stationPrivacy.ts): it never receives the ticket of a guest found by search.
    // The result panel says why (STATION_NO_BADGE_HINT).
    if (!attendee.checkInQrToken) return;
    setIdCardAttendee(attendee);
    setIdCardOpen(true);
  }, []);

  const refreshOfflineState = useCallback(async () => {
    if (stationMode) return;
    // Rosters of other events left on this device past their 24 hours go too.
    await purgeExpiredOfflineRosters().catch(() => undefined);
    const [roster, pendingCheckIns] = await Promise.all([
      getOfflineRoster(eventId),
      getPendingOfflineCheckIns(eventId),
    ]);
    setOfflineRoster(roster ?? null);
    setQueuedCount(pendingCheckIns.length);
  }, [eventId, stationMode]);

  useEffect(() => {
    if (stationMode) return;
    const initialOfflineState = window.setTimeout(() => {
      void refreshOfflineState();
    }, 0);
    const initialStatus = window.setTimeout(() => setIsOnline(navigator.onLine), 0);
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.clearTimeout(initialStatus);
      window.clearTimeout(initialOfflineState);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, [refreshOfflineState, stationMode]);

  useEffect(() => {
    // Turbopack's development chunks are replaced frequently and must never be
    // controlled by the offline worker. The worker is only an event-day
    // production feature for the check-in dashboard.
    if (stationMode || process.env.NODE_ENV !== "production" || !("serviceWorker" in navigator)) return;
    void navigator.serviceWorker.register("/sw.js", { scope: "/dashboard/", updateViaCache: "none" }).catch(() => {
      // Offline data remains available even if the browser disallows service workers.
    });
  }, [stationMode]);

  const downloadOfflineRoster = useCallback(() => {
    startTransition(async () => {
      if (!navigator.onLine) {
        showToast("Connect to the internet to download the attendee roster.", "warning");
        return;
      }
      const res = await downloadOfflineCheckInRoster({ organisationSlug, eventId });
      if (!res.ok) {
        showToast(res.error, "error");
        return;
      }
      const roster: OfflineRoster = {
        eventId,
        ...res.data!,
        version: OFFLINE_ROSTER_VERSION,
        // Attendee data must not persist on a shared device beyond the
        // event-day operational window (rows hold token hashes, not tokens).
        expiresAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
      };
      await saveOfflineRoster(roster);
      await refreshOfflineState();
      showToast("Offline roster saved to this device.", "success");
    });
  }, [eventId, organisationSlug, refreshOfflineState, showToast]);

  const syncOfflineQueue = useCallback(() => {
    startTransition(async () => {
      if (!navigator.onLine) {
        showToast("You are offline. Check-ins will sync when connected.", "warning");
        return;
      }
      // Batches the server takes in one go; the rest follow on the next sync.
      const pendingCheckIns = (await getPendingOfflineCheckIns(eventId)).slice(0, OFFLINE_SYNC_BATCH);
      if (pendingCheckIns.length === 0) return;
      const res = await syncOfflineCheckIns({
        organisationSlug,
        eventId,
        checkIns: offlineSyncEntries(pendingCheckIns),
      });
      if (!res.ok) {
        showToast(res.error, "error");
        return;
      }
      await removeQueuedOfflineCheckIns(completedOfflineQueueIds(pendingCheckIns, res.data!));
      await refreshOfflineState();
      router.refresh();
      const waiting = res.data!.failed.filter((item) => item.error === OFFLINE_SYNC_RATE_LIMITED).length;
      // Each reason is shown (a check-in undone after the scan says so), with the guest's name from the saved list.
      const names = new Map((offlineRoster?.rows ?? []).map((row) => [row.rsvpId, row.displayName] as const));
      const attention = offlineSyncAttentionMessage(res.data!.failed, names, OFFLINE_SYNC_RATE_LIMITED);
      if (attention) {
        showToast(attention, "warning", null, 12_000);
      } else if (waiting > 0) {
        showToast(`${waiting} check-in${waiting === 1 ? "" : "s"} will sync in a minute.`, "info");
      } else {
        showToast("Offline check-ins synced.", "success");
      }
    });
  }, [eventId, offlineRoster, organisationSlug, refreshOfflineState, router, showToast]);

  const clearOfflineRoster = useCallback(() => {
    startTransition(async () => {
      if (queuedCount > 0) {
        showToast("Sync pending check-ins before removing offline attendee data.", "warning");
        return;
      }
      await removeOfflineRoster(eventId);
      await refreshOfflineState();
      showToast("Offline attendee data removed from this device.", "success");
    });
  }, [eventId, queuedCount, refreshOfflineState, showToast]);

  useEffect(() => {
    if (!stationMode && isOnline && queuedCount > 0) syncOfflineQueue();
  }, [isOnline, queuedCount, stationMode, syncOfflineQueue]);

  useEffect(() => {
    const refreshWhenSafe = () => {
      if (shouldRefreshCheckIn({
        isVisible: document.visibilityState === "visible",
        isOnline,
        scanOpen,
        idCardOpen,
      })) {
        router.refresh();
      }
    };
    const interval = window.setInterval(refreshWhenSafe, 30_000);
    document.addEventListener("visibilitychange", refreshWhenSafe);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", refreshWhenSafe);
    };
  }, [idCardOpen, isOnline, router, scanOpen]);

  /**
   * Queues an offline check-in. `quiet` (fast scan mode) leaves the result,
   * badge, sound and toast to the caller. Resolves "queued", or "already"
   * when this device already holds one.
   */
  const queueLocalCheckIn = useCallback(async (attendee: OfflineAttendee, options: { quiet?: boolean; force?: boolean; qrToken?: string | null } = {}): Promise<"queued" | "already" | "none"> => {
    const checkedInAt = new Date().toISOString();
    const roster = await getOfflineRoster(eventId);
    if (!roster) {
      showToast("No offline roster is available for this event.", "error");
      return "none";
    }
    const day = offlineDayFor(roster);
    if (isQueuedOffline(await getPendingOfflineCheckIns(eventId), attendee.rsvpId, day)) {
      if (!options.quiet) showToast(`${attendee.displayName} is already waiting to sync${day ? ` for ${day.label}` : ""}.`, "info");
      return "already";
    }
    await saveOfflineRoster(markOfflineCheckIn(roster, attendee.rsvpId, checkedInAt, day));
    await queueOfflineCheckIn({ eventId, rsvpId: attendee.rsvpId, checkedInAt, force: options.force ?? override, ...(day ? { day: day.date } : {}) });
    if (options.quiet) {
      await refreshOfflineState();
      return "queued";
    }
    setLastResult({
      rsvpId: attendee.rsvpId,
      displayName: attendee.displayName,
      email: attendee.email,
      status: attendee.status,
      alreadyCheckedIn: false,
      checkedInAt,
      checkInQrToken: options.qrToken !== undefined ? options.qrToken : offlineBadgeQr(attendee, null),
      checkInDetails: attendee.checkInDetails ?? [],
      registrationDetails: attendee.registrationDetails ?? [],
      teamName: attendee.teamName ?? null,
      attendance: attendee.attendance ?? null,
      ...(day ? { checkInDay: day } : {}),
      kind: "success",
    });
    if (idCardPrintingEnabled) showIdCard({
      rsvpId: attendee.rsvpId,
      displayName: attendee.displayName,
      email: attendee.email,
      status: attendee.status,
      alreadyCheckedIn: false,
      checkedInAt,
      checkInQrToken: options.qrToken !== undefined ? options.qrToken : offlineBadgeQr(attendee, null),
      checkInDetails: attendee.checkInDetails ?? [],
      registrationDetails: attendee.registrationDetails ?? [],
      teamName: attendee.teamName ?? null,
      attendance: attendee.attendance ?? null,
    });
    playSuccessFeedback();
    await refreshOfflineState();
    showToast(`Checked in offline: ${attendee.displayName}`, "success");
    return "queued";
  }, [eventId, idCardPrintingEnabled, offlineDayFor, override, refreshOfflineState, showIdCard, showToast]);

  const openPreviewForScan = useCallback(
    (text: string) => {
      if (!navigator.onLine && !stationMode) {
        void (async () => {
          const roster = await getOfflineRoster(eventId);
          if (!roster) {
            showToast("No offline roster is available. Connect once and select Make available offline.", "warning");
            return;
          }
          const token = parseCheckInPayload(text);
          const match = matchOfflineAttendee(roster, token, await hashOfflineCode(token));
          if (match.kind !== "found") {
            showToast(
              match.kind === "stale-roster"
                ? "This pass QR isn't in the roster saved on this device. Connect and select Refresh roster."
                : match.kind === "pass-not-in-roster"
                  ? roster.walkIns
                    ? "Walk-ins need a connection. This pass isn't registered here yet: connect to the internet to add them."
                    : "This pass isn't in the offline roster. Check it in online when you're connected."
                  : "This ticket is not in the offline roster.",
              "error",
            );
            return;
          }
          const attendee = match.attendee;
          const gate = gateCheckInForStatus(attendee.status as RsvpStatus, override);
          const day = offlineDayFor(roster);
          const dayCheckedInAt = offlineCheckedInAt(attendee, day);
          setScanPreview({
            rsvpId: attendee.rsvpId,
            displayName: attendee.displayName,
            email: attendee.email,
            status: attendee.status,
            alreadyCheckedIn: Boolean(dayCheckedInAt),
            checkedInAt: dayCheckedInAt,
            ...(day ? { checkInDay: day } : {}),
            checkInQrToken: offlineBadgeQr(attendee, token),
            checkInDetails: attendee.checkInDetails ?? [],
            registrationDetails: attendee.registrationDetails ?? [],
            teamName: attendee.teamName ?? null,
            attendance: attendee.attendance ?? null,
            bookingCompanions: offlineBookingCompanions(roster, attendee, day),
            gate,
          });
          setScanIsOffline(true);
          setScanRawInput(null);
          setScanOpen(true);
        })();
        return;
      }
      startTransition(async () => {
        const res = stationMode
          ? await stationRequest("previewToken", { rawInput: text, force: override })
          : await previewCheckInByToken({ organisationSlug, eventId, rawInput: text, force: override, ...dayInput });
        if (!res.ok) {
          // A pass with no registration here, at an event that takes walk-ins.
          if (walkIns && res.code === "NOT_REGISTERED") {
            const walkIn = stationMode
              ? ((await stationRequest("previewWalkIn", { rawInput: text })) as unknown as { ok: true; data: WalkInPreviewData } | { ok: false; error: string })
              : await previewWalkIn({ organisationSlug, eventId, rawInput: text, ...dayInput });
            if (walkIn.ok) {
              setScanPreview(null);
              setScanOpen(false);
              setWalkInDialog({ rawInput: text, preview: walkIn.data! });
              return;
            }
          }
          showToast(res.error, "error");
          setScanPreview(null);
          setScanOpen(false);
          return;
        }
        if (walkIns && res.data!.walkInPromotion) {
          // Waitlisted at an event that takes walk-ins: confirm them at the door.
          setWalkInDialog({ rawInput: text, preview: res.data!.walkInPromotion });
          return;
        }
        setScanPreview(res.data!);
        setScanIsOffline(false);
        setScanRawInput(stationMode ? text : null);
        setScanOpen(true);
      });
    },
    [dayInput, eventId, offlineDayFor, organisationSlug, override, showToast, stationMode, stationRequest, walkIns],
  );

  /** Adds the walk-in (or confirms them from the waitlist) and checks them in, in one server transaction. */
  const confirmWalkIn = useCallback((overrideCapacity: boolean) => {
    if (!walkInDialog) return;
    const { rawInput } = walkInDialog;
    startTransition(async () => {
      if (!navigator.onLine) {
        showToast("Walk-ins need a connection. Connect to the internet and scan again.", "warning");
        return;
      }
      const res = stationMode
        ? await stationRequest("admitWalkIn", { rawInput, overrideCapacity })
        : await admitWalkIn({ organisationSlug, eventId, rawInput, overrideCapacity, ...dayInput });
      if (!res.ok) {
        showToast(res.error, "error");
        if (res.code === "CAPACITY_FULL") {
          // Someone else took the last place: show it as full so an allowed host can override.
          setWalkInDialog((current) => (current ? { ...current, preview: { ...current.preview, full: true } } : current));
        } else {
          setWalkInDialog(null);
        }
        return;
      }
      const d = res.data!;
      setWalkInDialog(null);
      setLastResult({ ...d, kind: d.alreadyCheckedIn ? "already" : "success", walkIn: d.walkIn ?? null });
      if (d.alreadyCheckedIn) {
        showToast("Already checked in", "info");
      } else {
        showToast(`${resultHeading({ kind: "success", walkIn: d.walkIn ?? null })}: ${d.displayName}`, "success");
        playSuccessFeedback();
      }
      if (idCardPrintingEnabled) showIdCard(d);
      setManual("");
      router.refresh();
    });
  }, [dayInput, eventId, idCardPrintingEnabled, organisationSlug, router, showIdCard, showToast, stationMode, stationRequest, walkInDialog]);

  /** Add walk-in (docs/FEATURES.md, "On-the-spot registration"): registered, confirmed and checked in in one server transaction. */
  const submitAddWalkIn = useCallback(async (person: AddWalkInPerson, overrideCapacity: boolean): Promise<AddWalkInAnswer> => {
    const payload = { name: person.name, ...(person.email ? { email: person.email } : {}), answers: person.answers };
    const res = stationMode
      ? ((await stationRequest("addWalkIn", { person: payload, overrideCapacity })) as unknown as { ok: true; data: CheckInResultData } | { ok: false; error: string; code?: string })
      : await (async () => {
          const added = await addWalkIn({ organisationSlug, eventId, person: payload, overrideCapacity, ...dayInput });
          return added.ok ? { ok: true as const, data: added.data!.result } : { ok: false as const, error: added.error, code: added.code };
        })();
    if (!res.ok) return { ok: false, error: res.error, code: res.code };
    const d = res.data;
    setLastResult({ ...d, kind: "success", walkIn: "added" });
    showToast(`${resultHeading({ kind: "success", walkIn: "added" })}: ${d.displayName}`, "success");
    playSuccessFeedback();
    if (idCardPrintingEnabled) showIdCard(d);
    router.refresh();
    return { ok: true };
  }, [dayInput, eventId, idCardPrintingEnabled, organisationSlug, router, showIdCard, showToast, stationMode, stationRequest]);

  /* ---------- Fast scan mode (docs/EVENT_GROUPS.md, "Fast scan mode") ---------- */

  // Opt-in per device, off by default; the existing confirm flow is unchanged when off.
  const [fastScanOn, setFastScanOn] = useState(false);
  const [fastScanSound, setFastScanSound] = useState(true);
  useEffect(() => {
    const t = window.setTimeout(() => {
      try {
        setFastScanOn(window.localStorage.getItem(FAST_SCAN_STORAGE_KEY) === "1");
        setFastScanSound(window.localStorage.getItem(FAST_SCAN_SOUND_STORAGE_KEY) !== "0");
      } catch {
        /* storage unavailable: keep the defaults */
      }
    }, 0);
    return () => window.clearTimeout(t);
  }, []);
  const changeFastScan = (on: boolean) => {
    setFastScanOn(on);
    if (on) unlockFastScanAudio();
    try {
      window.localStorage.setItem(FAST_SCAN_STORAGE_KEY, on ? "1" : "0");
    } catch {
      /* storage unavailable: the switch still works for this visit */
    }
  };
  const changeFastScanSound = (on: boolean) => {
    setFastScanSound(on);
    if (on) unlockFastScanAudio();
    try {
      window.localStorage.setItem(FAST_SCAN_SOUND_STORAGE_KEY, on ? "1" : "0");
    } catch {
      /* storage unavailable */
    }
  };
  const [fastShowing, setFastShowing] = useState<FastScanResult | null>(null);
  const [fastLast, setFastLast] = useState<FastScanResult | null>(null);
  const [fastBusy, setFastBusy] = useState(false);
  const fastBusyRef = useRef(false);
  const fastHoldUntil = useRef(0);
  const fastClearTimer = useRef<number | null>(null);
  const repeatFilter = useRef(createRepeatFilter());
  // The live count: the server's numbers, nudged by this device's scans until the next refresh.
  const [fastCount, setFastCount] = useState(() => ({ source: stats, delta: 0 }));
  if (fastCount.source !== stats) setFastCount({ source: stats, delta: 0 });
  useEffect(() => () => {
    if (fastClearTimer.current) window.clearTimeout(fastClearTimer.current);
  }, []);

  const showFastResult = useCallback((result: FastScanResult) => {
    setFastShowing(result);
    // Undo stays on the last check-in this device made, until the next one.
    if (result.rsvpId) setFastLast(result);
    if (result.rsvpId && result.outcome !== "already") setFastCount((current) => ({ ...current, delta: current.delta + 1 }));
    playFastScanFeedback(result.outcome, { sound: fastScanSound });
    fastHoldUntil.current = Date.now() + FAST_SCAN_RESULT_MS;
    if (fastClearTimer.current) window.clearTimeout(fastClearTimer.current);
    fastClearTimer.current = window.setTimeout(() => setFastShowing(null), FAST_SCAN_RESULT_MS);
  }, [fastScanSound]);

  /** Offline fast scan: registered guests from the saved list only; walk-ins need a connection. */
  const fastScanOffline = useCallback(async (token: string): Promise<FastScanResult> => {
    const roster = await getOfflineRoster(eventId);
    if (!roster) return { outcome: "error", name: null, detail: "No offline list on this device. Connect and select Make available offline.", rsvpId: null };
    const match = matchOfflineAttendee(roster, token, await hashOfflineCode(token));
    if (match.kind !== "found") {
      if (match.kind === "pass-not-in-roster") {
        return { outcome: "not-registered", name: null, detail: roster.walkIns ? "Walk-ins need a connection. Nothing was saved." : "Not in the offline list. Check it in when you're connected.", rsvpId: null };
      }
      return { outcome: "error", name: null, detail: match.kind === "stale-roster" ? "The saved list is out of date. Connect and select Refresh roster." : "This ticket is not in the offline list.", rsvpId: null };
    }
    const attendee = match.attendee;
    const gate = gateCheckInForStatus(attendee.status as RsvpStatus, false);
    if (!gate.ok) return { outcome: "error", name: attendee.displayName, detail: gate.reason, rsvpId: null };
    if (offlineCheckedInAt(attendee, offlineDayFor(roster))) return { outcome: "already", name: attendee.displayName, detail: "On this device", rsvpId: null };
    const queued = await queueLocalCheckIn(attendee, { quiet: true, force: false });
    if (queued === "already") return { outcome: "already", name: attendee.displayName, detail: "Waiting to sync", rsvpId: null };
    if (queued === "none") return { outcome: "error", name: attendee.displayName, detail: "No offline list on this device.", rsvpId: null };
    // Offline check-ins can't be undone until they sync, so no Undo here.
    return { outcome: "checked-in", name: attendee.displayName, detail: "Saved offline: syncs when connected", rsvpId: null };
  }, [eventId, offlineDayFor, queueLocalCheckIn]);

  /**
   * One scan, no confirm tap: a large result for about a second, then ready
   * again. The same code is ignored for a few seconds. Never uses the
   * waitlist override or a capacity override: those stay in the normal flow.
   */
  const runFastScan = useCallback((text: string) => {
    const token = parseCheckInPayload(text);
    if (!token) return;
    const now = Date.now();
    if (fastBusyRef.current || now < fastHoldUntil.current || repeatFilter.current.seen(token, now)) return;
    fastBusyRef.current = true;
    setFastBusy(true);
    void (async () => {
      let result: FastScanResult;
      try {
        if (!navigator.onLine && !stationMode) {
          result = await fastScanOffline(token);
        } else {
          const res = stationMode
            ? await stationRequest("fastScan", { rawInput: text })
            : await fastScan({ organisationSlug, eventId, rawInput: text, ...dayInput });
          const outcome = fastScanOutcome(res);
          if (res.ok) {
            const d = res.data!;
            result = {
              outcome,
              name: d.displayName,
              detail: [d.walkIn === "promoted" ? "Confirmed from the waitlist" : d.checkInDay ? d.checkInDay.label : null, d.notAtMainEntryToday ? MAIN_ENTRY_NOTE_TEXT : null].filter(Boolean).join(" · ") || null,
              rsvpId: canUndoFastScan(outcome) || outcome === "already" ? d.rsvpId : null,
            };
          } else {
            result = {
              outcome,
              name: null,
              detail: outcome === "not-registered" ? (walkIns ? "This pass can't be added here." : "Not registered for this event.") : res.error,
              rsvpId: null,
            };
          }
        }
      } catch {
        result = { outcome: "error", name: null, detail: "Check-in could not be completed. Try again.", rsvpId: null };
        repeatFilter.current.forget(token);
      }
      // "Already checked in" shows the person but offers no Undo of someone else's check-in.
      showFastResult(result.outcome === "already" ? { ...result, rsvpId: null } : result);
      fastBusyRef.current = false;
      setFastBusy(false);
      setManual("");
      if (result.outcome === "checked-in" || result.outcome === "added") router.refresh();
    })();
  }, [dayInput, eventId, fastScanOffline, organisationSlug, router, showFastResult, stationMode, stationRequest, walkIns]);

  const onScan = useCallback(
    (text: string) => {
      if (fastScanOn) {
        runFastScan(text);
        return;
      }
      // Keep a scanned ticket from being replaced while staff confirm or print
      // the attendee currently at the desk.
      if (scanOpen || idCardOpen || walkInDialog) return;
      openPreviewForScan(text);
    },
    [fastScanOn, idCardOpen, openPreviewForScan, runFastScan, scanOpen, walkInDialog],
  );

  /**
   * "Check in all" for an event-group booking (docs/EVENT_GROUPS.md): checks
   * in the scanned person and everyone else in their booking registered for
   * this event, each with their own record; never overrides. Online at the
   * desk, at the PIN station (by the scanned code only), and offline from the
   * saved roster, where each person is queued as an ordinary offline check-in.
   */
  const confirmBooking = useCallback(() => {
    if (!scanPreview) return;
    const summarise = (people: Array<{ displayName: string; outcome: "checked-in" | "queued" | "already" | "skipped"; reason?: string }>, offline: boolean) => {
      const done = people.filter((person) => person.outcome === "checked-in" || person.outcome === "queued").length;
      const already = people.filter((person) => person.outcome === "already").length;
      const skipped = people.filter((person) => person.outcome === "skipped");
      const parts = [
        done ? `${offline ? "Saved offline" : "Checked in"} ${done} ${done === 1 ? "person" : "people"}` : "Nobody new to check in",
        already ? `${already} already in` : null,
        skipped.length ? `not checked in: ${skipped.map((person) => `${person.displayName} (${person.reason ?? "skipped"})`).join(", ")}` : null,
      ].filter(Boolean);
      showToast(`${parts.join("; ")}.`, skipped.length ? "warning" : done ? "success" : "info");
      if (done) playSuccessFeedback();
      setScanOpen(false);
      setScanPreview(null);
      setScanRawInput(null);
      setManual("");
    };
    if (scanIsOffline) {
      // A second tap while this one is queueing would queue the same people twice.
      if (offlineBookingBusy.current) return;
      offlineBookingBusy.current = true;
      void (async () => {
        try {
          const roster = await getOfflineRoster(eventId);
          const attendee = roster?.rows.find((row) => row.rsvpId === scanPreview.rsvpId);
          if (!roster || !attendee) {
            showToast("This attendee is no longer in the offline roster.", "error");
            return;
          }
          const day = offlineDayFor(roster);
          const plan = planOfflineBookingCheckIn(roster, attendee, await getPendingOfflineCheckIns(eventId), day);
          const people: Parameters<typeof summarise>[0] = [];
          for (const entry of plan) {
            if (entry.outcome !== "queue") {
              people.push({ displayName: entry.attendee.displayName, outcome: entry.outcome, reason: entry.reason });
              continue;
            }
            // One ordinary queued check-in per person; the sync validates each.
            const queued = await queueLocalCheckIn(entry.attendee, { quiet: true, force: false });
            people.push({ displayName: entry.attendee.displayName, outcome: queued === "queued" ? "queued" : queued === "already" ? "already" : "skipped", reason: queued === "none" ? "no offline roster" : undefined });
          }
          if (plan[0]?.outcome !== "skipped") {
            const checkedInAt = offlineCheckedInAt((await getOfflineRoster(eventId))?.rows.find((row) => row.rsvpId === attendee.rsvpId) ?? attendee, day);
            setLastResult({ ...scanPreview, bookingCompanions: undefined, alreadyCheckedIn: plan[0]?.outcome === "already", checkedInAt, kind: plan[0]?.outcome === "already" ? "already" : "success" });
          }
          summarise(people, true);
        } finally {
          offlineBookingBusy.current = false;
        }
      })();
      return;
    }
    if (stationMode && !scanRawInput) return;
    startTransition(async () => {
      const res = stationMode
        ? ((await stationRequest("checkInBooking", { rawInput: scanRawInput })) as unknown as { ok: true; data: BookingCheckInData } | { ok: false; error: string })
        : await checkInBooking({ organisationSlug, eventId, rsvpId: scanPreview.rsvpId, ...dayInput });
      if (!res.ok) {
        showToast(res.error, "error");
        return;
      }
      const { people, scanned } = res.data!;
      if (scanned) setLastResult({ ...scanned, kind: scanned.alreadyCheckedIn ? "already" : "success" });
      summarise(people, false);
      router.refresh();
    });
  }, [dayInput, eventId, offlineDayFor, organisationSlug, queueLocalCheckIn, router, scanIsOffline, scanPreview, scanRawInput, showToast, stationMode, stationRequest]);

  const confirmScan = useCallback(() => {
    if (!scanPreview) return;
    if (scanIsOffline) {
      void (async () => {
        const roster = await getOfflineRoster(eventId);
        const attendee = roster?.rows.find((row) => row.rsvpId === scanPreview.rsvpId);
        if (!attendee) {
          showToast("This attendee is no longer in the offline roster.", "error");
          return;
        }
        if (offlineCheckedInAt(attendee, offlineDayFor(roster))) {
          setLastResult({ ...scanPreview, kind: "already" });
          showToast("Already checked in on this device", "info");
        } else {
          await queueLocalCheckIn(attendee, { qrToken: scanPreview.checkInQrToken });
        }
        setScanOpen(false);
        setScanPreview(null);
        setScanIsOffline(false);
        setManual("");
      })();
      return;
    }
    startTransition(async () => {
      const res = stationMode
        ? await stationRequest("checkInRsvp", { rsvpId: scanPreview.rsvpId, force: override })
        : await checkInByRsvpId({ organisationSlug, eventId, rsvpId: scanPreview.rsvpId, force: override, ...dayInput });
      if (!res.ok) {
        if (res.needsForce) {
          showToast(`${res.error} Enable “Override” and try again.`, "warning");
        } else {
          showToast(res.error, "error");
        }
        return;
      }
      // The station's confirm goes by registration id, so keep the ticket code
      // and email the scanned preview already showed for this same guest.
      const d = stationMode && scanPreview.rsvpId === res.data!.rsvpId
        ? { ...res.data!, checkInQrToken: res.data!.checkInQrToken ?? scanPreview.checkInQrToken, email: scanPreview.email ?? res.data!.email }
        : res.data!;
      if (d.alreadyCheckedIn) {
        setLastResult({ ...d, kind: "already" });
        showToast("Already checked in", "info");
      } else {
        setLastResult({ ...d, kind: "success" });
        showToast(`Checked in: ${d.displayName}`, "success");
        playSuccessFeedback();
      }
      if (idCardPrintingEnabled) showIdCard(d);
      setLookupRows((rows) => rows.map((row) => (
        row.rsvpId === d.rsvpId
          ? { ...row, checkedInAt: d.checkedInAt }
          : row
      )));
      setScanOpen(false);
      setScanPreview(null);
      setManual("");
      router.refresh();
    });
  }, [dayInput, eventId, idCardPrintingEnabled, offlineDayFor, organisationSlug, override, queueLocalCheckIn, router, scanIsOffline, scanPreview, showIdCard, showToast, stationMode, stationRequest]);

  useEffect(() => {
    if (!scanOpen) return;
    const t = window.setTimeout(() => {
      confirmRef.current?.focus();
    }, 0);
    return () => window.clearTimeout(t);
  }, [scanOpen]);

  const onManualSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (fastScanOn) {
      // A typed code is deliberate: don't hold it back as a repeat.
      repeatFilter.current.forget(parseCheckInPayload(manual));
      runFastScan(manual);
      return;
    }
    openPreviewForScan(manual);
  };

  const runLookup = useCallback(() => {
    if (!navigator.onLine && !stationMode) {
      void (async () => {
        const q = lookupQuery.trim().toLowerCase();
        const roster = await getOfflineRoster(eventId);
        if (!roster) {
          showToast("No offline roster is available for this event.", "warning");
          return;
        }
        setLookupRows(
          q.length < 2
            ? []
            : roster.rows
                .filter((row) => row.displayName.toLowerCase().includes(q) || row.email?.toLowerCase().includes(q) || row.teamName?.toLowerCase().includes(q))
                .slice(0, 12)
                .map((row) => ({ rsvpId: row.rsvpId, displayName: row.displayName, email: row.email, status: row.status, checkedInAt: offlineCheckedInAt(row, offlineDayFor(roster)), teamName: row.teamName, attendance: row.attendance })),
        );
      })();
      return;
    }
    startTransition(async () => {
      const res = stationMode
        ? await stationRequest("lookup", { query: lookupQuery })
        : await lookupAttendeesForCheckIn({ organisationSlug, eventId, query: lookupQuery, ...dayInput });
      if (!res.ok) {
        showToast(res.error, "error");
        return;
      }
      setLookupRows(res.data!.rows);
    });
  }, [dayInput, eventId, lookupQuery, offlineDayFor, organisationSlug, showToast, stationMode, stationRequest]);

  const checkInRow = (row: LookupRow, force: boolean) => {
    if (!navigator.onLine && !stationMode) {
      void (async () => {
        const roster = await getOfflineRoster(eventId);
        const attendee = roster?.rows.find((item) => item.rsvpId === row.rsvpId);
        if (!attendee) {
          showToast("This attendee is not available in the offline roster.", "error");
          return;
        }
        const gate = gateCheckInForStatus(attendee.status as RsvpStatus, force);
        if (!gate.ok) {
          showToast(gate.reason, "warning");
          return;
        }
        if (offlineCheckedInAt(attendee, offlineDayFor(roster))) {
          showToast(`${attendee.displayName} was already checked in.`, "info");
          return;
        }
        setScanPreview({
          rsvpId: attendee.rsvpId,
          displayName: attendee.displayName,
          email: attendee.email,
          status: attendee.status,
          alreadyCheckedIn: false,
          checkedInAt: null,
          checkInQrToken: offlineBadgeQr(attendee, null),
          checkInDetails: attendee.checkInDetails ?? [],
          registrationDetails: attendee.registrationDetails ?? [],
          teamName: attendee.teamName ?? null,
          attendance: attendee.attendance ?? null,
          bookingCompanions: offlineBookingCompanions(roster!, attendee, offlineDayFor(roster)),
          gate,
        });
        setScanIsOffline(true);
        setScanRawInput(null);
        setScanOpen(true);
      })();
      return;
    }
    startTransition(async () => {
      const res = stationMode
        ? await stationRequest("previewRsvp", { rsvpId: row.rsvpId, force })
        : await previewCheckInByRsvpId({ organisationSlug, eventId, rsvpId: row.rsvpId, force, ...dayInput });
      if (!res.ok) {
        if (res.needsForce) {
          showToast(`${res.error} Enable “Override” and try again.`, "warning");
        } else {
          showToast(res.error, "error");
        }
        return;
      }
      setScanPreview(res.data!);
      setScanIsOffline(false);
      setScanRawInput(null);
      setScanOpen(true);
    });
  };

  const viewAttendee = (row: LookupRow) => {
    startTransition(async () => {
      const res = stationMode
        ? await stationRequest("previewRsvp", { rsvpId: row.rsvpId, force: false })
        : await previewCheckInByRsvpId({ organisationSlug, eventId, rsvpId: row.rsvpId, force: false, ...dayInput });
      if (!res.ok) return showToast(res.error, "error");
      setDetailsAttendee(res.data!);
    });
  };

  // Recent check-ins: the server's newest page plus any older pages loaded
  // with "Load more"; each refresh merges its new first page in at the top.
  const [recentList, setRecentList] = useState<RecentList<CheckInRecentRow> & { source: CheckInRecentRow[] }>(() => ({ source: recent, rows: recent, cursor: recentNextCursor }));
  if (recentList.source !== recent) {
    setRecentList({ source: recent, ...mergeRecentFirstPage(recentList, { rows: recent, nextCursor: recentNextCursor }) });
  }
  const [loadingOlder, setLoadingOlder] = useState(false);
  // The phone list and the wider table show the same rows; only the visible one takes focus.
  const recentListFocus = useLoadMoreFocus(recentList.rows.length);
  const recentTableFocus = useLoadMoreFocus(recentList.rows.length);

  const loadOlderCheckIns = async () => {
    const cursor = recentList.cursor;
    if (!cursor || loadingOlder) return;
    recentListFocus.beforeLoadMore();
    recentTableFocus.beforeLoadMore();
    setLoadingOlder(true);
    try {
      let page: { rows: CheckInRecentRow[]; nextCursor: string | null } | null = null;
      let error = "Could not load more check-ins.";
      if (stationMode) {
        const response = await fetch("/api/check-in/station", { method: "POST", headers: { "Content-Type": "application/json" }, credentials: "same-origin", body: JSON.stringify({ organisationSlug, eventSlug, action: "recent", cursor }) });
        const result = (await response.json()) as { ok: true; data: { rows: CheckInRecentRow[]; nextCursor: string | null } } | { ok: false; error: string };
        if (result.ok) page = result.data;
        else error = result.error;
      } else {
        const result = await loadRecentCheckIns({ organisationSlug, eventId, cursor, ...dayInput });
        if (result.ok && result.data) page = result.data;
        else if (!result.ok) error = result.error;
      }
      if (!page) {
        showToast(error, "error");
        return;
      }
      const loaded = page;
      // Ignore a page that arrives after a refresh restarted the list.
      setRecentList((current) => (current.cursor === cursor ? { ...current, ...appendRecentPage(current, loaded) } : current));
    } catch {
      showToast("Could not load more check-ins.", "error");
    } finally {
      setLoadingOlder(false);
    }
  };

  /**
   * The door station may undo only check-ins a station made in the last 10
   * minutes; the server marks those rows (`stationMayUndo`), and Undo is
   * hidden on the others. The signed-in desk can undo any check-in.
   */
  const canUndo = (row: { stationMayUndo?: boolean }) => !stationMode || row.stationMayUndo === true;

  const onUndo = (rsvpId: string, onDone?: () => void) => {
    startTransition(async () => {
      const res = stationMode ? await stationRequest("undo", { rsvpId }) : await undoCheckIn({ organisationSlug, eventId, rsvpId, ...dayInput });
      if (!res.ok) {
        showToast(res.error, "error");
        return;
      }
      onDone?.();
      setRecentList((current) => ({ ...current, rows: current.rows.filter((row) => row.rsvpId !== rsvpId) }));
      showToast(res.data?.walkInRemoved ? "Check-in removed. The walk-in registration was removed too, so the place is free again." : "Check-in removed", "success");
      router.refresh();
    });
  };

  const rosterNeedsRefresh = !stationMode && offlineRoster ? offlineRosterNeedsRefresh(offlineRoster, { dailyCheckIn: Boolean(checkInDay) }) : false;

  const rate =
    stats.confirmed > 0
      ? Math.round((stats.checkedIn / stats.confirmed) * 1000) / 10
      : 0;

  const closeScan = () => {
    setScanOpen(false);
    setScanPreview(null);
    setScanRawInput(null);
  };

  return (
    <div className="flex flex-col gap-5">
      <header className="flex flex-col gap-4 border-b border-line pb-5 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          {stationMode ? (
            <>
              <p className="text-sm font-semibold text-ink-muted">Venue check-in</p>
              <h1 className="break-words font-display text-[26px] font-extrabold leading-tight tracking-[-0.02em] text-ink">{eventTitle}</h1>
            </>
          ) : (
            <h2 className="text-h4 text-ink">Check-in desk</h2>
          )}
        </div>
        <div className="flex items-center gap-4">
          <div className="min-w-[132px]">
            {checkInDay ? <p className="text-caption font-semibold text-ink-muted">{todayCheckInDate ? checkInDayHeading(checkInDay, todayCheckInDate) : checkInDay.label}</p> : null}
            <p className="font-display text-ink">
              <span className="text-[28px] font-extrabold">{stats.checkedIn}</span>
              <span className="text-base font-semibold text-ink-muted"> / {stats.confirmed} confirmed</span>
            </p>
            <p className="text-caption text-ink-muted">{stats.confirmed > 0 ? `${rate}% checked in` : "No confirmed RSVPs yet"}</p>
            {checkInDay && stats.checkedInAnyDay !== undefined ? <p className="text-caption text-ink-muted">Any day: {stats.checkedInAnyDay}</p> : null}
            {stats.confirmed > 0 ? <ProgressBar value={stats.checkedIn} max={stats.confirmed} tone="success" label="Checked in" className="mt-1.5" /> : null}
          </div>
          {!stationMode ? <Chip tone={isOnline ? "success" : "warning"} icon={<span className="size-2 rounded-full bg-current" />}>{isOnline ? "Online" : "Offline"}</Chip> : null}
        </div>
      </header>

      {!stationMode && checkInDay && checkInDays.length > 0 && todayCheckInDate ? (
        <CheckInDayPicker eventId={eventId} days={checkInDays} selected={checkInDay} todayDate={todayCheckInDate} fromUrl={dayFromUrl} />
      ) : null}

      {!stationMode ? (
        <section className={cn("flex flex-col gap-3 rounded-lg border p-4 sm:flex-row sm:items-center sm:justify-between", offlineRoster ? "border-transparent bg-success-bg" : "border-line bg-subtle")}>
          <div className="flex items-start gap-3">
            <span aria-hidden className={cn("mt-0.5 [&_svg]:size-5", offlineRoster ? "text-success-fg" : "text-ink-muted")}>{offlineRoster ? <CloudCheck /> : <CloudOff />}</span>
            <div>
              <p className="text-label text-ink">{offlineRoster ? "Offline check-in ready" : "Offline check-in is not ready"}</p>
              <p className="text-sm text-ink-secondary">
                {offlineRoster
                  ? `${offlineRoster.rows.length} attendees saved on this device${queuedCount ? ` · ${queuedCount} waiting to sync` : ""}.`
                  : "Download the attendee roster while online to scan and search without a connection."}
              </p>
              {rosterNeedsRefresh ? (
                <p role="status" className="mt-1 text-sm font-semibold text-warning-fg">
                  This event&apos;s check-in has changed since the roster was saved. Download the roster again before going offline.
                </p>
              ) : null}
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            <InstallCheckInAppButton />
            <Button size="sm" variant="secondary" startIcon={<Download />} onClick={downloadOfflineRoster} disabled={pending || !isOnline}>
              {offlineRoster ? "Refresh roster" : "Make available offline"}
            </Button>
            {offlineRoster ? (
              <Button size="sm" variant="dangerQuiet" onClick={clearOfflineRoster} disabled={pending || queuedCount > 0}>
                Remove offline data
              </Button>
            ) : null}
            {queuedCount > 0 ? (
              <Button size="sm" variant="primary" startIcon={<RefreshCw />} onClick={syncOfflineQueue} disabled={pending || !isOnline}>
                Sync {queuedCount}
              </Button>
            ) : null}
          </div>
        </section>
      ) : null}

      <div className="flex flex-col gap-3 rounded-lg border border-line bg-canvas p-4 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
        <div className="flex flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2.5">
            <Switch id="check-in-fast-scan" checked={fastScanOn} onCheckedChange={changeFastScan} aria-describedby="check-in-fast-scan-help" />
            <label htmlFor="check-in-fast-scan" className="text-label text-ink">Fast scan</label>
            {fastScanOn ? (
              <>
                <Switch id="check-in-fast-scan-sound" checked={fastScanSound} onCheckedChange={changeFastScanSound} />
                <label htmlFor="check-in-fast-scan-sound" className="text-label text-ink">Sound</label>
              </>
            ) : null}
          </div>
          <p id="check-in-fast-scan-help" className="text-caption text-ink-muted">
            {fastScanOn ? "Each scan checks in straight away, with no confirm step. At walk-in events a free place also confirms a waitlisted pass; otherwise waitlisted and full need the normal flow." : "Check in on each scan without confirming. Saved on this device."}
          </p>
        </div>
        {showOverride ? (
          <div className="flex items-center gap-2.5">
            <Switch id="check-in-override" checked={override} onCheckedChange={setOverride} />
            <label htmlFor="check-in-override" className="text-label text-ink">Override waitlist</label>
            <Tooltip content="Allows check-in for waitlisted attendees only. Pending approval and rejected registrations remain blocked.">
              <IconButton label="About override check-in" size="sm"><Info /></IconButton>
            </Tooltip>
          </div>
        ) : null}
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <div className="flex items-center gap-2.5">
            <Switch id="check-in-id-cards" checked={idCardPrintingEnabled} onCheckedChange={(enabled) => { setIdCardPrintingEnabled(enabled); if (!enabled) setIdCardOpen(false); }} aria-describedby="check-in-id-cards-help" />
            <label htmlFor="check-in-id-cards" className="text-label text-ink">ID card printing</label>
          </div>
          {idCardPrintingEnabled ? <Button size="sm" variant="secondary" startIcon={<Printer />} onClick={() => { setIdCardAttendee(null); setIdCardOpen(true); }}>Set up cards</Button> : null}
          {badgePrintHref && !stationMode ? (
            <Button asChild size="sm" variant="quiet">
              <Link href={badgePrintHref}>Print badges in bulk</Link>
            </Button>
          ) : null}
        </div>
        <p id="check-in-id-cards-help" className="sr-only">Off by default. Enable it when this desk should offer cards after check-in.</p>
      </div>

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)]">
        <div className="flex flex-col gap-5">
          <section aria-labelledby="scan-title" className="flex flex-col gap-3">
            <div>
              <h2 id="scan-title" className="text-h4 text-ink">Scan QR</h2>
              <p className="text-sm text-ink-muted">Point the camera at an attendee ticket QR. Codes contain only a secret ticket link — no personal data in the barcode.</p>
            </div>
            {fastScanOn ? (
              <FastScanStatus
                eventTitle={eventTitle}
                checkedIn={stats.checkedIn + fastCount.delta}
                of={walkIns ? capacity : stats.confirmed}
                showing={fastShowing}
                last={fastLast}
                pending={fastBusy || pending}
                offline={!stationMode && !isOnline}
                onUndo={(rsvpId) => onUndo(rsvpId, () => {
                  setFastLast(null);
                  setFastCount((current) => ({ ...current, delta: current.delta - 1 }));
                })}
              />
            ) : null}
            <CheckInQrScanner onScan={onScan} disabled={pending} />
          </section>

          <section aria-labelledby="manual-title" className="flex flex-col gap-3 rounded-lg border border-line bg-canvas p-4">
            <div>
              <h2 id="manual-title" className="text-title text-ink">Manual code</h2>
              <p className="text-sm text-ink-muted">Paste a ticket URL or the opaque code from the attendee&apos;s phone.</p>
            </div>
            <form onSubmit={onManualSubmit} className="flex flex-col gap-2.5">
              <label htmlFor="check-in-manual" className="sr-only">URL or code</label>
              <Textarea id="check-in-manual" rows={2} placeholder="URL or code" value={manual} onChange={(e) => setManual(e.target.value)} disabled={pending} />
              <Button type="submit" variant="primary" disabled={pending || fastBusy || !manual.trim()} className="self-start">
                {fastScanOn ? "Check in" : "Preview"}
              </Button>
            </form>
          </section>

          {standaloneWalkIns ? (
            <section aria-labelledby="walk-in-title" className="flex flex-col gap-3 rounded-lg border border-line bg-canvas p-4">
              <div>
                <h2 id="walk-in-title" className="text-title text-ink">Walk-ins</h2>
                <p className="text-sm text-ink-muted">Someone without a registration? Add them here while there is room. They are checked in straight away.</p>
              </div>
              <Button variant="secondary" startIcon={<UserPlus />} onClick={() => setAddWalkInOpen(true)} disabled={pending || (!stationMode && !isOnline)} className="self-start">
                Add walk-in
              </Button>
              {!stationMode && !isOnline ? <p className="text-sm text-ink-muted">Walk-ins need a connection.</p> : null}
            </section>
          ) : null}
        </div>

        <div className="flex flex-col gap-5">
          {lastResult ? (
            <section
              role="status"
              className={cn("flex flex-col gap-3 rounded-xl p-6", lastResult.kind === "already" ? "bg-emphasis text-ink" : "bg-success-solid text-white")}
            >
              {lastResult.kind === "already" ? (
                <span aria-hidden className="flex size-14 items-center justify-center rounded-full bg-canvas">
                  <Info className="size-6" />
                </span>
              ) : (
                <span className="self-start rounded-[20px] bg-white p-3">
                  <DotFace mood="wink" size={72} colors={{ O: "#18181B" }} />
                </span>
              )}
              <div>
                <p className="text-[15px] font-semibold">
                  {resultHeading(lastResult)}
                  {lastResult.checkInDay ? ` · ${lastResult.checkInDay.label}` : null}
                </p>
                <p className="break-words font-display text-[34px] font-extrabold leading-none tracking-[-0.03em]">{lastResult.displayName}</p>
                {lastResult.teamName ? <p className="mt-1.5 flex items-center gap-1.5 text-[15px] font-semibold"><Users aria-hidden className="size-4 shrink-0" /><span className="sr-only">Team: </span>{lastResult.teamName}</p> : null}
                {isCrewTicket(lastResult) ? <p className="mt-1.5 flex items-center gap-1.5 text-[15px] font-semibold"><BadgeCheck aria-hidden className="size-4 shrink-0" />Event crew</p> : null}
                <MainEntryNote data={lastResult} variant="line" />
                <p className="mt-2 text-sm opacity-90">
                  {lastResult.email ?? ""}
                  {lastResult.email && lastResult.checkedInAt ? " · " : ""}
                  {lastResult.checkedInAt ? <CheckInTimestamp value={lastResult.checkedInAt} /> : null}
                </p>
                <CheckInDetailsList details={lastResult.checkInDetails} />
              </div>
              <div className="mt-2 flex flex-wrap gap-2">
                <Button size="sm" variant={lastResult.kind === "already" ? "secondary" : "inverse"} startIcon={<X />} onClick={() => setLastResult(null)}>
                  Next guest
                </Button>
                {idCardPrintingEnabled && lastResult.checkInQrToken ? (
                  <Button size="sm" variant="secondary" startIcon={<Printer />} onClick={() => showIdCard(lastResult)}>
                    Print ID card
                  </Button>
                ) : null}
                {idCardPrintingEnabled && !lastResult.checkInQrToken ? <p className="basis-full text-sm opacity-90">{STATION_NO_BADGE_HINT}</p> : null}
              </div>
            </section>
          ) : null}

          <section aria-labelledby="search-title" className="flex flex-col gap-3 rounded-lg border border-line bg-canvas p-4">
            <h2 id="search-title" className="text-title text-ink">Search attendees</h2>
            <div className="flex gap-2">
              {/* The lookup also matches team names on TEAM events (docs/TEAMS.md), so say so. */}
              <label htmlFor="check-in-search" className="sr-only">{teamEvent ? "Name, email or team" : "Name or email"}</label>
              <Input
                id="check-in-search"
                placeholder={teamEvent ? "Name, email or team" : "Name or email"}
                value={lookupQuery}
                onChange={(e) => setLookupQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    runLookup();
                  }
                }}
              />
              <Button variant="primary" startIcon={<Search />} onClick={runLookup} disabled={pending}>
                Search
              </Button>
            </div>
            {lookupRows.length > 0 ? (
              <ul className="flex flex-col divide-y divide-line">
                {lookupRows.map((row) => (
                  <li key={row.rsvpId} className="flex items-center gap-3 py-2.5">
                    <div className="min-w-0 flex-1">
                      <button type="button" id={`lookup-name-${row.rsvpId}`} onClick={() => viewAttendee(row)} disabled={pending} className="block max-w-full text-left text-[15px] font-semibold text-ink wrap-anywhere underline-offset-4 hover:underline">
                        {row.displayName}
                      </button>
                      {row.email ? <p className="text-sm text-ink-muted wrap-anywhere">{row.email}</p> : null}
                      {row.teamName ? <p className="text-sm text-ink-secondary wrap-anywhere"><span className="sr-only">Team: </span>{row.teamName}</p> : null}
                      <div className="mt-1 flex flex-wrap gap-1">
                        <StatusChip status={row.status} />
                        <AttendanceChip state={row.attendance} />
                        {row.checkedInAt ? <Chip size="sm" tone="success" icon={<Check />}>Checked in</Chip> : null}
                      </div>
                    </div>
                    {row.checkedInAt ? (
                      canUndo(row) ? <Button size="sm" variant="quiet" onClick={() => onUndo(row.rsvpId)} disabled={pending || !isOnline} aria-label={`Undo check-in for ${row.displayName}`}>Undo</Button> : null
                    ) : (
                      <Button size="sm" variant="primary" onClick={() => checkInRow(row, override)} disabled={pending} aria-describedby={`lookup-name-${row.rsvpId}`}>Check in</Button>
                    )}
                  </li>
                ))}
              </ul>
            ) : null}
          </section>
        </div>
      </div>

      <Dialog open={scanOpen} onOpenChange={(next) => { if (!next) closeScan(); }}>
        <DialogContent
          size="sm"
          hideClose={stationMode}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              if (scanPreview?.gate.ok) confirmScan();
            }
          }}
        >
          <DialogHeader title="Confirm check-in" />
          <DialogBody className="flex flex-col gap-2">
            {scanPreview ? (
              <>
                <p className="font-display text-[24px] font-extrabold leading-tight text-ink wrap-anywhere">{scanPreview.displayName}</p>
                <p className="text-sm text-ink-muted wrap-anywhere">{scanPreview.email ?? "—"}</p>
                {scanPreview.teamName ? <p className="flex items-center gap-1.5 text-sm font-semibold text-ink"><Users aria-hidden className="size-4 shrink-0" /><span className="min-w-0 wrap-anywhere">Team: {scanPreview.teamName}</span></p> : null}
                <div className="flex flex-wrap gap-1.5 pt-1">
                  <StatusChip status={scanPreview.status} />
                  <CrewChip data={scanPreview} />
                  <AttendanceChip state={scanPreview.attendance} />
                  {scanPreview.alreadyCheckedIn ? <Chip size="sm" tone="neutral">Already checked in</Chip> : null}
                  <MainEntryNote data={scanPreview} variant="chip" />
                </div>
                {!scanPreview.gate.ok ? <Callout tone={scanPreview.gate.blocked ? "danger" : "warning"}>{scanPreview.gate.reason}</Callout> : null}
                <div className="text-ink"><CheckInDetailsList details={scanPreview.checkInDetails} /></div>
                {scanPreview.bookingCompanions?.length ? (
                  <section aria-label="Also in this booking" className="mt-1 flex flex-col gap-1.5 rounded-lg border border-line p-3">
                    <h3 className="text-label text-ink">Also in this booking</h3>
                    <ul className="flex flex-col gap-1">
                      {scanPreview.bookingCompanions.map((person) => (
                        <li key={person.rsvpId} className="flex flex-wrap items-center justify-between gap-2 text-sm text-ink">
                          <span className="min-w-0 font-semibold wrap-anywhere">{person.displayName}</span>
                          {person.alreadyCheckedIn ? <Chip size="sm" tone="success" icon={<Check />}>Checked in</Chip> : <StatusChip status={person.status} />}
                        </li>
                      ))}
                    </ul>
                  </section>
                ) : null}
                <p className="text-caption text-ink-muted">Press Enter to confirm.</p>
              </>
            ) : null}
          </DialogBody>
          <DialogFooter>
            <Button variant="secondary" onClick={closeScan}>Cancel</Button>
            {scanPreview?.bookingCompanions?.length && (scanIsOffline || !stationMode || scanRawInput) ? (
              <Button
                variant="secondary"
                onClick={confirmBooking}
                disabled={pending || (scanPreview.alreadyCheckedIn && scanPreview.bookingCompanions.every((person) => person.alreadyCheckedIn))}
              >
                Check in all ({scanPreview.bookingCompanions.length + 1})
              </Button>
            ) : null}
            <Button
              ref={(el) => {
                confirmRef.current = el;
              }}
              variant="primary"
              onClick={confirmScan}
              disabled={!scanPreview?.gate.ok || pending}
              autoFocus
            >
              Confirm
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {standaloneWalkIns ? (
        <AddWalkInDialog open={addWalkInOpen} onOpenChange={setAddWalkInOpen} questions={standaloneWalkIns.questions} canOverride={standaloneWalkIns.canOverride} submit={submitAddWalkIn} />
      ) : null}
      <Dialog open={Boolean(walkInDialog)} onOpenChange={(next) => { if (!next) setWalkInDialog(null); }}>
        <DialogContent
          size="sm"
          hideClose={stationMode}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              if (walkInDialog && !walkInDialog.preview.full && !pending) confirmWalkIn(false);
            }
          }}
        >
          <DialogHeader title={walkInDialog?.preview.registration === "waitlisted" ? "Confirm from the waitlist" : "Add walk-in"} />
          <DialogBody className="flex flex-col gap-2">
            {walkInDialog ? (
              <>
                <p className="font-display text-[24px] font-extrabold leading-tight text-ink wrap-anywhere">{walkInDialog.preview.name}</p>
                <div className="flex flex-wrap gap-1.5">
                  {walkInDialog.preview.registration === "waitlisted" ? <Chip size="sm" tone="warning">Waitlisted</Chip> : <Chip size="sm" tone="neutral">Not registered for this event</Chip>}
                </div>
                <p className="text-sm text-ink-secondary">{placesTakenLabel(walkInDialog.preview.placesTaken, walkInDialog.preview.capacity)}</p>
                {walkInDialog.preview.full ? (
                  <Callout tone="danger">
                    Full: {placesTakenLabel(walkInDialog.preview.placesTaken, walkInDialog.preview.capacity)}.
                    {walkInDialog.preview.canOverride ? " You can still add them over capacity; this is recorded in the audit log." : stationMode ? " Nobody more can be added at the door." : " Only someone who manages registrations can add them over capacity."}
                  </Callout>
                ) : (
                  <p className="text-sm text-ink">
                    {walkInDialog.preview.registration === "waitlisted"
                      ? "There is room: confirming takes a place and checks them in."
                      : "Adding them registers them for this event and checks them in."}
                  </p>
                )}
                {!walkInDialog.preview.full ? <p className="text-caption text-ink-muted">Press Enter to confirm.</p> : null}
              </>
            ) : null}
          </DialogBody>
          <DialogFooter>
            <Button variant="secondary" onClick={() => setWalkInDialog(null)}>Cancel</Button>
            {walkInDialog?.preview.full ? (
              walkInDialog.preview.canOverride ? (
                <Button variant="danger" onClick={() => confirmWalkIn(true)} disabled={pending}>Add over capacity</Button>
              ) : null
            ) : (
              <Button variant="primary" onClick={() => confirmWalkIn(false)} disabled={pending} autoFocus>
                {walkInDialog?.preview.registration === "waitlisted" ? "Confirm and check in" : "Add and check in"}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <IdCardPrintDialog
        key={eventId}
        open={idCardOpen}
        onClose={() => setIdCardOpen(false)}
        eventId={eventId}
        eventTitle={eventTitle}
        organisationName={organisationName}
        organisationLogoUrl={organisationLogoUrl}
        attendee={idCardAttendee ? {
          displayName: idCardAttendee.displayName,
          email: idCardAttendee.email,
          checkInQrToken: idCardAttendee.checkInQrToken ?? "",
          checkInDetails: idCardAttendee.checkInDetails,
          registrationDetails: idCardAttendee.registrationDetails,
          teamName: idCardAttendee.teamName ?? null,
        } : null}
        registrationFields={registrationFields}
        teamEvent={teamEvent}
        organisationSlug={organisationSlug}
        sharedDesign={sharedBadgeDesign}
        canSaveSharedDesign={canSaveBadgeDesign && !stationMode}
      />

      <Dialog open={Boolean(detailsAttendee)} onOpenChange={(next) => { if (!next) setDetailsAttendee(null); }}>
        <DialogContent size="sm">
          <DialogHeader title="Attendee details" />
          <DialogBody className="flex flex-col gap-2.5 text-ink">
            {detailsAttendee ? (
              <>
                <p className="text-[19px] font-bold">{detailsAttendee.displayName}</p>
                <p className="text-sm text-ink-muted">{detailsAttendee.email ?? "No email address"}</p>
                {detailsAttendee.teamName ? <p className="text-sm">Team: <span className="font-semibold">{detailsAttendee.teamName}</span></p> : null}
                <div className="flex flex-wrap gap-1.5">
                  <StatusChip status={detailsAttendee.status} />
                  <CrewChip data={detailsAttendee} />
                  <AttendanceChip state={detailsAttendee.attendance} />
                  {detailsAttendee.alreadyCheckedIn ? <Chip size="sm" tone="success">Already checked in</Chip> : null}
                </div>
                {detailsAttendee.checkedInAt ? <p className="text-sm">Checked in: <CheckInTimestamp value={detailsAttendee.checkedInAt} /></p> : null}
                {detailsAttendee.checkInDetails.length > 0 ? <div><p className="text-label">Check-in details</p><CheckInDetailsList details={detailsAttendee.checkInDetails} /></div> : null}
                {detailsAttendee.registrationDetails.length > 0 ? <div><p className="text-label">Registration details</p><RegistrationDetailsList details={detailsAttendee.registrationDetails} /></div> : null}
              </>
            ) : null}
          </DialogBody>
          <DialogFooter>
            <Button variant="secondary" onClick={() => setDetailsAttendee(null)}>Close</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <section aria-labelledby="recent-title" className="flex flex-col gap-3">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 id="recent-title" className="text-h4 text-ink">Recent check-ins</h2>
            {!stationMode ? <p className="text-caption text-ink-muted">This page refreshes automatically while it is open.{attendeeExportHref ? " The attendee CSV includes every check-in time." : ""}</p> : null}
          </div>
          {attendeeExportHref ? (
            <Button asChild size="sm" variant="secondary" startIcon={<Download />}>
              <a href={attendeeExportHref}>Download attendee CSV</a>
            </Button>
          ) : null}
        </div>
        {recentList.rows.length === 0 ? (
          <p className="text-body-ui text-ink-muted">No check-ins yet.</p>
        ) : (
          <>
            <ul id={recentListFocus.listId} className="flex flex-col divide-y divide-line rounded-lg border border-line bg-canvas px-4 sm:hidden">
              {recentList.rows.map((r) => (
                <li key={r.rsvpId} className="flex items-center gap-3 py-3">
                  <Check aria-hidden className="size-4 shrink-0 text-success-fg" />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[15px] font-semibold text-ink" title={r.displayName}>{r.displayName}</p>
                    {r.email ? <p className="truncate text-sm text-ink-muted" title={r.email}>{r.email}</p> : null}
                    <p className="text-caption text-ink-muted"><CheckInTimestamp value={r.checkedInAt} /></p>
                  </div>
                  {canUndo(r) ? <Button size="sm" variant="quiet" onClick={() => onUndo(r.rsvpId)} disabled={pending || !isOnline}>Undo check-in</Button> : null}
                </li>
              ))}
            </ul>
            <div className="hidden sm:block">
              <Table label="Recent check-ins">
                <THead>
                  <tr>
                    <TH>Name</TH>
                    <TH>Email</TH>
                    <TH>Checked in</TH>
                    <TH className="text-right">Undo</TH>
                  </tr>
                </THead>
                <TBody id={recentTableFocus.listId}>
                  {recentList.rows.map((r) => (
                    <TR key={r.rsvpId}>
                      <TD className="font-semibold">{r.displayName}</TD>
                      <TD className="text-ink-secondary">{r.email ?? "—"}</TD>
                      <TD className="text-ink-secondary"><CheckInTimestamp value={r.checkedInAt} /></TD>
                      <TD className="text-right">
                        {canUndo(r) ? <Button size="sm" variant="quiet" onClick={() => onUndo(r.rsvpId)} disabled={pending || !isOnline} aria-label={`Undo check-in for ${r.displayName}`}>Undo</Button> : null}
                      </TD>
                    </TR>
                  ))}
                </TBody>
              </Table>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-3 text-sm text-ink-secondary">
              <span aria-live="polite">Showing {recentList.rows.length} of {Math.max(stats.checkedIn, recentList.rows.length)} checked in</span>
              {recentList.cursor ? (
                <Button size="sm" variant="secondary" loading={loadingOlder} loadingLabel="Loading…" onClick={() => void loadOlderCheckIns()}>
                  Load more
                </Button>
              ) : null}
            </div>
          </>
        )}
      </section>

      {!stationMode ? (
        <p className="text-sm text-ink-muted">
          Each attendee has a unique ticket URL under <code className="font-mono text-[0.85em]">/ticket/&lt;code&gt;</code>. Use <strong>Copy ticket</strong> in the attendee list to share it, or open the check-in page from the event dashboard on a tablet at the door.
        </p>
      ) : null}
    </div>
  );
}
