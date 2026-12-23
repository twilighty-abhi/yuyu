/**
 * Pure helpers behind the phone number box (components/rsvp/PhoneNumberInput):
 * how a stored E.164 value splits into calling code and number, and what
 * typing or pasting into the box stores. Server checks live in lib/phone.ts.
 */
import { phoneCountryForNumber, type PhoneCountry } from "@/lib/phoneCountries";

/** E.164 allows 15 digits including the calling code; Indian mobiles have 10 after +91. */
export function nationalMaxLength(country: PhoneCountry) {
  return country.dial === "91" ? 10 : Math.max(1, 15 - country.dial.length);
}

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
 * The stored value after someone types or pastes `text` into the number box
 * while `country` is chosen. A number starting with "+" or "00" is taken as
 * complete (its calling code picks the country); anything else is the number
 * after the chosen code. Only digits are kept, at most 15 in all.
 */
export function phoneValueFromInput(text: string, country: PhoneCountry | undefined): { value: string; country?: PhoneCountry } {
  const trimmed = text.trim();
  if (trimmed.startsWith("+") || trimmed.startsWith("00") || !country) {
    const digits = (trimmed.startsWith("00") ? trimmed.slice(2) : trimmed).replace(/\D/g, "").slice(0, 15);
    if (!digits) return { value: "" };
    const value = `+${digits}`;
    return { value, country: phoneCountryForNumber(value, country?.iso) };
  }
  let digits = trimmed.replace(/\D/g, "");
  // Indian numbers are often written with a leading 0 or 91; keep the ten digits.
  if (country.dial === "91" && digits.length > 10) {
    if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
    else if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
  }
  digits = digits.slice(0, nationalMaxLength(country));
  return { value: digits ? `+${country.dial}${digits}` : "" };
}
