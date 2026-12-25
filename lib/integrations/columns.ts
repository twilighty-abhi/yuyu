import type { RsvpStatus } from "@prisma/client";
import { zonedIsoWithOffset } from "@/lib/timeZone";

/*
 * What an integration sync may copy (docs/INTEGRATIONS.md, "Columns"). The
 * organiser ticks every column explicitly; nothing is copied by default.
 * Pure, so the settings screen and the worker share one catalogue.
 *
 * Never a column, whatever is asked: ticket, check-in, certificate, pass,
 * manage or invitation links and tokens (they are bearer capabilities), user
 * ids, guardian details, attendance notes and feedback. A registration answer
 * is copied only when its own question is ticked.
 */

export const BASE_SYNC_COLUMNS = ["name", "email", "status", "registeredAt", "checkedInAt"] as const;
export const TEAM_SYNC_COLUMNS = ["team", "teamRole"] as const;
type FixedColumn = (typeof BASE_SYNC_COLUMNS)[number] | (typeof TEAM_SYNC_COLUMNS)[number];

export const FIXED_COLUMN_LABELS: Record<FixedColumn, string> = {
  name: "Name",
  email: "Email",
  status: "Status",
  registeredAt: "Registered at",
  checkedInAt: "Checked in at",
  team: "Team",
  teamRole: "Team role",
};

/** At most this many columns in one sync (the database CHECK allows 60). */
export const MAX_SYNC_COLUMNS = 50;
/** Longest value written to one cell or property; longer answers are cut with an ellipsis. */
export const MAX_SYNC_VALUE_LENGTH = 2000;

const ANSWER_PREFIX = "answer:";
const COLUMN_KEY = /^(?:name|email|status|registeredAt|checkedInAt|team|teamRole|answer:[A-Za-z0-9_-]{1,64})$/;

export type SyncColumnOption = {
  key: string;
  label: string;
  /** "answer" columns hold what guests typed; the screen says so. */
  kind: "fixed" | "answer";
};

export type SyncEventShape = {
  registrationMode: "INDIVIDUAL" | "TEAM" | string;
  fields: ReadonlyArray<{ id: string; label: string }>;
};

export function answerColumnKey(fieldId: string) {
  return `${ANSWER_PREFIX}${fieldId}`;
}

export function answerFieldId(key: string): string | null {
  return key.startsWith(ANSWER_PREFIX) ? key.slice(ANSWER_PREFIX.length) : null;
}

export function isSyncColumnKey(value: unknown): value is string {
  return typeof value === "string" && COLUMN_KEY.test(value);
}

/** The columns an event offers, in display order: the fixed ones, team ones on team events, then each question. */
export function syncColumnOptions(event: SyncEventShape): SyncColumnOption[] {
  const fixed: FixedColumn[] = [...BASE_SYNC_COLUMNS, ...(event.registrationMode === "TEAM" ? TEAM_SYNC_COLUMNS : [])];
  return [
    ...fixed.map((key) => ({ key, label: FIXED_COLUMN_LABELS[key], kind: "fixed" as const })),
    ...event.fields.map((field) => ({ key: answerColumnKey(field.id), label: field.label.trim() || "Untitled question", kind: "answer" as const })),
  ];
}

export type ColumnValidation = { ok: true; columns: string[] } | { ok: false; error: string };

/** Checks a chosen column list against what the event offers; keeps the event's display order. */
export function validateSyncColumns(chosen: readonly string[], options: readonly SyncColumnOption[]): ColumnValidation {
  const wanted = new Set(chosen);
  if (wanted.size === 0) return { ok: false, error: "Choose at least one column." };
  if (wanted.size > MAX_SYNC_COLUMNS) return { ok: false, error: `Choose at most ${MAX_SYNC_COLUMNS} columns.` };
  const available = new Set(options.map((option) => option.key));
  for (const key of wanted) {
    if (!available.has(key)) return { ok: false, error: "A chosen column is no longer available. Refresh and try again." };
  }
  return { ok: true, columns: options.filter((option) => wanted.has(option.key)).map((option) => option.key) };
}

/**
 * Header labels for stored column keys. A question deleted since the sync was
 * set up keeps a placeholder header and empty cells until the columns are
 * edited, so other columns never shift under people's formulas.
 */
export function syncColumnHeaders(columns: readonly string[], event: SyncEventShape): string[] {
  const labels = new Map(syncColumnOptions(event).map((option) => [option.key, option.label]));
  return columns.map((key) => labels.get(key) ?? (answerFieldId(key) ? "Removed question" : key));
}

/** Header labels for the audit record: the names of the columns, never a value. */
export function auditColumnNames(columns: readonly string[], event: SyncEventShape) {
  return syncColumnHeaders(columns, event).join(", ").slice(0, 1000);
}

const STATUS_LABELS: Record<RsvpStatus, string> = {
  CONFIRMED: "Confirmed",
  WAITLISTED: "Waitlisted",
  PENDING_APPROVAL: "Pending approval",
  REJECTED: "Declined",
};

export type SyncAnswerValue = { valueText: string | null; valueBool: boolean | null; valueNumber: number | null; valueDate: Date | null };

/** One registration as the worker loads it (lib/integrations/worker.ts). */
export type SyncRegistration = {
  id: string;
  status: RsvpStatus;
  isCrew: boolean;
  createdAt: Date;
  checkedInAt: Date | null;
  name: string;
  email: string;
  team: { name: string; leaderRsvpId: string | null } | null;
  /** Answers by question id; a multiple-choice question has one per choice (lib/rsvpCore.ts). */
  answers: ReadonlyMap<string, readonly SyncAnswerValue[]>;
};

/** Group stored answer rows by question, keeping their order, so every choice of a multiple-choice answer is kept. */
export function groupSyncAnswers<T extends SyncAnswerValue & { fieldId: string }>(answers: readonly T[]): Map<string, SyncAnswerValue[]> {
  const byField = new Map<string, SyncAnswerValue[]>();
  for (const answer of answers) {
    const list = byField.get(answer.fieldId);
    if (list) list.push(answer);
    else byField.set(answer.fieldId, [answer]);
  }
  return byField;
}

function oneAnswerText(answer: SyncAnswerValue) {
  if (answer.valueText != null) return answer.valueText;
  if (answer.valueBool != null) return answer.valueBool ? "Yes" : "No";
  if (answer.valueNumber != null) return String(answer.valueNumber);
  if (answer.valueDate != null) return answer.valueDate.toISOString().slice(0, 10);
  return "";
}

/** One cell: the question's answers joined with ", ", as in the attendee list. */
function answerText(answers: readonly SyncAnswerValue[] | undefined) {
  if (!answers || answers.length === 0) return "";
  return answers
    .map(oneAnswerText)
    .filter((text) => text.length > 0)
    .join(", ");
}

/** Control characters out, length capped. Values are plain text: adapters write them literally, never as formulas. */
export function cleanSyncValue(value: string) {
  const text = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
  return text.length > MAX_SYNC_VALUE_LENGTH ? `${text.slice(0, MAX_SYNC_VALUE_LENGTH - 1)}…` : text;
}

/** The values of one registration, by column key, in the event's time zone. */
export function syncRowValues(columns: readonly string[], registration: SyncRegistration, timeZone: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const key of columns) {
    let value = "";
    switch (key) {
      case "name":
        value = registration.name;
        break;
      case "email":
        value = registration.email;
        break;
      case "status":
        value = registration.isCrew ? "Crew" : STATUS_LABELS[registration.status];
        break;
      case "registeredAt":
        value = zonedIsoWithOffset(registration.createdAt, timeZone);
        break;
      case "checkedInAt":
        value = registration.checkedInAt ? zonedIsoWithOffset(registration.checkedInAt, timeZone) : "";
        break;
      case "team":
        value = registration.team?.name ?? "";
        break;
      case "teamRole":
        value = registration.team ? (registration.team.leaderRsvpId === registration.id ? "Leader" : "Member") : "Solo";
        break;
      default: {
        const fieldId = answerFieldId(key);
        value = fieldId ? answerText(registration.answers.get(fieldId)) : "";
      }
    }
    values[key] = cleanSyncValue(value);
  }
  return values;
}
