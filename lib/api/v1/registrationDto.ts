import type { RegistrationFieldType } from "@prisma/client";
import { parseFieldSettings } from "@/lib/registrationFields";
import { isAnonymisedEmail } from "@/lib/personalData/placeholder";
import type { ApiScope } from "@/lib/api/v1/scopes";
import type { AnswerValue, RegistrationInclude } from "@/lib/api/v1/schemas";

/*
 * Pure shaping for the machine API registration reads (docs/API.md,
 * lib/api/v1/registrations.ts). No database access, so the rules for names,
 * contact details and answers are unit-tested on their own.
 */

/** The extra scope each optional part of a registration needs, on top of registrations:read. */
export const REGISTRATION_INCLUDE_SCOPES: Record<RegistrationInclude, ApiScope> = {
  attendance: "participants:attendance:read",
  contact: "participants:contact:read",
  answers: "participants:answers:read",
};

/** True when every requested part is covered by the client's scopes. */
export function hasIncludeScopes(includes: readonly RegistrationInclude[], scopes: ReadonlySet<string>) {
  return includes.every((include) => scopes.has(REGISTRATION_INCLUDE_SCOPES[include]));
}

/** The name the dashboard shows: the account's name, the name given at registration, or a neutral word. */
export function registrationDisplayName(row: { guestName: string | null; user: { name: string | null } | null }) {
  return row.user?.name?.trim() || row.guestName?.trim() || "Participant";
}

/** A child a parent registered in the same form (attendeeKey `child:<parentRsvpId>:<n>`). */
export function isChildRegistration(attendeeKey: string) {
  return attendeeKey.startsWith("child:");
}

function realEmail(value: string | null | undefined) {
  const email = value?.trim();
  return email && !isAnonymisedEmail(email) ? email : null;
}

/**
 * Contact details: the address the registration was made with (the
 * account's, or the one typed in), and for a child the parent as they
 * registered. Anonymising placeholders are never returned as addresses.
 */
export function registrationContact(row: {
  attendeeKey: string;
  guestEmail: string | null;
  guardianName: string | null;
  guardianEmail: string | null;
  user: { email: string | null } | null;
}) {
  const child = isChildRegistration(row.attendeeKey);
  return {
    email: realEmail(row.user?.email) ?? realEmail(row.guestEmail),
    guardianName: child ? row.guardianName?.trim() || null : null,
    guardianEmail: child ? realEmail(row.guardianEmail) : null,
  };
}

/** A choice question's options from the stored JSON, trimmed, in order. */
export function fieldOptions(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter(Boolean);
}

const CHOICE_TYPES: ReadonlySet<RegistrationFieldType> = new Set<RegistrationFieldType>(["SELECT", "RADIO", "MULTI_SELECT"]);

/** A question for the field list: options only for choice questions, "Other" only where the form accepts it. */
export function registrationFieldDto(field: {
  key: string;
  label: string;
  type: RegistrationFieldType;
  required: boolean;
  options: unknown;
  settings: unknown;
  helpText: string;
}) {
  const choice = CHOICE_TYPES.has(field.type);
  return {
    key: field.key,
    label: field.label,
    type: field.type,
    required: field.required,
    options: choice ? fieldOptions(field.options) : null,
    allowOther: choice && parseFieldSettings(field.settings).allowOther === true,
    helpText: field.helpText,
  };
}

type StoredAnswer = {
  fieldId: string;
  valueText: string | null;
  valueBool: boolean | null;
  valueNumber: number | null;
  valueDate: Date | null;
};

function singleValue(answer: StoredAnswer): AnswerValue | null {
  if (answer.valueText !== null) return answer.valueText;
  if (answer.valueBool !== null) return answer.valueBool;
  if (answer.valueNumber !== null) return answer.valueNumber;
  if (answer.valueDate !== null) return answer.valueDate.toISOString().slice(0, 10);
  return null;
}

/**
 * Answers by question key. Several choices (one stored row each) become a
 * list in the question's option order, a typed-in "Other" last; every other
 * question has one value. Answers to questions no longer on the form are
 * left out (deleting a question deletes its answers anyway).
 */
export function registrationAnswers(
  fields: ReadonlyArray<{ id: string; key: string; type: RegistrationFieldType; options: unknown }>,
  answers: readonly StoredAnswer[],
): Record<string, AnswerValue> {
  const byField = new Map<string, StoredAnswer[]>();
  for (const answer of answers) {
    const list = byField.get(answer.fieldId);
    if (list) list.push(answer);
    else byField.set(answer.fieldId, [answer]);
  }
  const result: Record<string, AnswerValue> = {};
  for (const field of fields) {
    const stored = byField.get(field.id);
    if (!stored?.length) continue;
    if (field.type === "MULTI_SELECT") {
      const order = fieldOptions(field.options);
      const rank = (value: string) => {
        const index = order.indexOf(value);
        return index === -1 ? order.length : index;
      };
      const picked = [...new Set(stored.map((answer) => answer.valueText).filter((value): value is string => value !== null))];
      result[field.key] = picked.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
      continue;
    }
    const value = singleValue(stored[0]!);
    if (value !== null) result[field.key] = value;
  }
  return result;
}
