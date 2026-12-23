/**
 * Pure helpers behind the phone number box (components/rsvp/PhoneNumberInput):
 * how a stored E.164 value splits into calling code and number, and what the
 * text in the box stores. Server checks live in lib/phone.ts.
 */
import { phoneCountryForNumber, type PhoneCountry } from "@/lib/phoneCountries";

/**
 * Countries whose numbers are written at home with a leading trunk "0" that
 * is dropped in international form (UK "07700 900123" is +44 7700 900123).
 * Countries that keep the 0 internationally (Italy, Côte d'Ivoire…) are not
 * listed, and neither is anywhere we aren't sure of: their digits are kept.
 */
const TRUNK_ZERO = new Set([
  "GB", "IE", "AU", "NZ", "DE", "FR", "NL", "BE", "CH", "AT", "SE", "FI", "DK", "NO", "PT", "PL", "IL", "TR", "EG", "ZA", "NG", "KE",
  "AE", "SA", "QA", "OM", "KW", "BH", "PK", "BD", "LK", "NP", "MY", "ID", "TH", "PH", "JP", "KR", "CN", "TW", "VN",
]);

export function phoneHint(country: PhoneCountry | undefined) {
  if (!country) return "Enter the full international number, starting with +.";
  return country.dial === "91" ? "Indian mobile numbers must be 10 digits and start with 6–9." : "Enter the number without the country code.";
}

/**
 * What the number box shows for a stored value and the country chosen in
 * the picker: the digits after the calling code, or the whole value when its
 * calling code isn't one we list.
 */
export function splitPhoneValue(value: string, chosen: PhoneCountry): { country: PhoneCountry | undefined; national: string } {
  if (!value) return { country: chosen, national: "" };
  if (!value.startsWith("+")) return { country: chosen, national: value.replace(/\D/g, "") };
  const country = phoneCountryForNumber(value, chosen.iso);
  return country ? { country, national: value.slice(country.dial.length + 1) } : { country: undefined, national: value };
}

/**
 * Tidies the digits after a calling code: drops the home trunk "0" where the
 * country uses one, and for India a repeated "91" (12 digits) or a leading 0
 * (11 digits). Anything else is kept as typed, so a wrong length shows an
 * error instead of being cut short.
 */
function cleanNational(country: PhoneCountry, digits: string) {
  if (country.dial === "91") {
    if (digits.length === 11 && digits.startsWith("0")) return digits.slice(1);
    if (digits.length === 12 && digits.startsWith("91")) return digits.slice(2);
    return digits;
  }
  return TRUNK_ZERO.has(country.iso) && digits.startsWith("0") ? digits.slice(1) : digits;
}

/** Text in the box that is a complete international number (or the start of one). */
export function isInternationalText(text: string) {
  const trimmed = text.trim();
  return trimmed.startsWith("+") || trimmed.startsWith("00");
}

/**
 * The stored value for the text in the number box while `country` is
 * chosen. Text starting with "+" or "00" is a complete number: its calling
 * code, once recognisable, picks the country (returned) and is never added a
 * second time. Anything else is the number after the chosen code. Only
 * digits are kept; nothing is cut, so a number that is too long fails
 * validation with a message rather than being saved shortened.
 */
export function phoneValueFromInput(text: string, country: PhoneCountry | undefined): { value: string; country?: PhoneCountry } {
  const trimmed = text.trim();
  if (isInternationalText(trimmed) || !country) {
    const digits = (trimmed.startsWith("00") ? trimmed.slice(2) : trimmed).replace(/\D/g, "");
    if (!digits) return { value: "" };
    const found = phoneCountryForNumber(`+${digits}`, country?.iso);
    if (!found) return { value: `+${digits}` };
    return { value: `+${found.dial}${cleanNational(found, digits.slice(found.dial.length))}`, country: found };
  }
  const digits = cleanNational(country, trimmed.replace(/\D/g, ""));
  return { value: digits ? `+${country.dial}${digits}` : "" };
}
