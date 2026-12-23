import type { RsvpStatus } from "@prisma/client";
import type { AttendanceState } from "@/lib/attendanceCheck";
import type { ManualRsvpField } from "@/components/attendees/ManualRsvpDialog";

/** One registration as the dashboard guest list and its dialogs receive it. */
export type AttendeeRow = {
  id: string;
  status: RsvpStatus;
  createdAt: string;
  guestEmail: string | null;
  guestName?: string | null;
  user: { id: string; name: string | null; email: string | null } | null;
  checkedInAt: string | null;
  /** Per-day check-in events: the days this guest was checked in on ("Day 2 · 10:14"). */
  dayCheckIns?: { date: string; number: number | null; checkedInAt: string }[];
  /** Custom check-in lists ("Swag", "Lunch") this guest has been checked into. */
  listCheckIns?: { listName: string; checkedInAt: string }[];
  ticketUrl: string;
  /** TEAM events: the registration's team (null when solo; absent elsewhere). */
  team?: { id: string; name: string; isLeader: boolean } | null;
  /** One-off events: the attendance confirmation badge (state null: no badge) and the guest's note. */
  attendance?: { state: AttendanceState | null; note: string | null; respondedAt: string | null };
  /** Event-group pass registrations (docs/EVENT_GROUPS.md): who booked, and whether this person is the contact. */
  pass?: { contactName: string; isContact: boolean; isMinor: boolean } | null;
  /** A child registered by their parent on a single event (docs/FEATURES.md, "Registering children"). */
  childOf?: { name: string } | null;
  answers?: { label: string; value: string }[];
  rawAnswers?: Array<{
    fieldId: string;
    valueText?: string | null;
    valueBool?: boolean | null;
    valueNumber?: number | null;
    valueDate?: string | null;
  }>;
  registrationFields?: ManualRsvpField[];
};
