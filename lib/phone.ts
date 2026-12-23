import { phoneCountryForNumber } from "@/lib/phoneCountries";

/**
 * Normalize a user-entered international telephone number towards E.164:
 * trims, turns a leading "00" into "+", and drops spaces, dashes, dots and
 * brackets. Anything else is kept, so a value with letters stays invalid.
 */
export function normalizeInternationalPhone(value: string) {
  const compact = value.trim().replace(/[()\s.\-]+/g, "");
  return compact.startsWith("00") ? `+${compact.slice(2)}` : compact;
}

/**
 * Validate an E.164 number. Only Indian (+91) numbers get a format rule: an
 * Indian mobile number is exactly ten digits and begins 6–9. Every other
 * country is only checked for shape (digits, at most 15 of them, a number
 * after the calling code); there are deliberately no other per-country rules.
 */
export function isValidInternationalPhone(value: string) {
  if (!/^\+[1-9]\d{1,14}$/.test(value)) return false;
  if (value.startsWith("+91")) return /^\+91[6-9]\d{9}$/.test(value);
  const country = phoneCountryForNumber(value);
  return !country || value.length > country.dial.length + 1;
}

/** Short message for a number that fails `isValidInternationalPhone`. */
export function phoneFormatError(value: string) {
  return value.startsWith("+91") ? "Enter a valid 10-digit Indian mobile number." : "Enter a valid phone number, including the country code.";
}

export function phoneValidationMessage(label: string, value: string) {
  return value.startsWith("+91")
    ? `${label} must be a valid 10-digit Indian mobile number.`
    : `${label} must be a valid phone number (include country code).`;
}
