/**
 * The values anonymising writes in place of a person (lib/personalData/anonymise.ts,
 * docs/PERSONAL_DATA.md). Kept free of database imports so mail paths can
 * recognise a placeholder address without loading the registry.
 */

/** The name an anonymised person is shown as. */
export const ANONYMISED_NAME = "Deleted person";

/**
 * The reserved top-level domain `.invalid` (RFC 2606) never resolves, so a
 * placeholder address can never receive mail. The row id keeps placeholders
 * unique where an email column is unique per event or group.
 */
export const ANONYMISED_EMAIL_DOMAIN = "anonymised.invalid";

export function anonymisedEmail(rowId: string) {
  return `removed+${rowId}@${ANONYMISED_EMAIL_DOMAIN}`;
}

/**
 * Whether an address is an anonymising placeholder. Yuyu never mails one:
 * broadcast recipient lists skip it and outbox delivery drops a queued
 * message addressed to it before it uses any of the send allowance.
 */
export function isAnonymisedEmail(email: unknown): boolean {
  return typeof email === "string" && email.trim().toLowerCase().endsWith(`@${ANONYMISED_EMAIL_DOMAIN}`);
}
