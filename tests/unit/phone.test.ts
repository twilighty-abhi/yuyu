import { describe, expect, it } from "vitest";
import {
  isValidInternationalPhone,
  normalizeInternationalPhone,
  phoneFormatError,
  phoneValidationMessage,
} from "@/lib/phone";
import { countryForTimeZone, phoneCountry, phoneCountryForNumber, PHONE_COUNTRIES } from "@/lib/phoneCountries";
import { phoneHint, phoneValueFromInput, splitPhoneValue } from "@/lib/phoneInput";

const country = (iso: string) => phoneCountry(iso)!;

/**
 * Types `text` one key at a time the way PhoneNumberInput does: the box keeps
 * the typed text, and a recognised calling code switches the country.
 */
function typeKeys(text: string, start: string) {
  let current = country(start);
  let value = "";
  let typed = "";
  for (const key of text) {
    typed += key;
    const next = phoneValueFromInput(typed, current);
    if (next.country) current = next.country;
    value = next.value;
  }
  return { value, country: current.iso };
}

describe("international phone validation", () => {
  it("accepts valid Indian mobile numbers", () => {
    const phone = normalizeInternationalPhone("+91 98765-43210");
    expect(phone).toBe("+919876543210");
    expect(isValidInternationalPhone(phone)).toBe(true);
  });

  it("rejects Indian numbers with an invalid prefix or length", () => {
    expect(isValidInternationalPhone("+915876543210")).toBe(false);
    expect(isValidInternationalPhone("+91987654321")).toBe(false);
    expect(isValidInternationalPhone("+9198765432101")).toBe(false);
    expect(phoneValidationMessage("Phone", "+915876543210")).toBe("Phone must be a valid 10-digit Indian mobile number.");
    expect(phoneFormatError("+915876543210")).toBe("Enter a valid 10-digit Indian mobile number.");
  });

  it("accepts pasted numbers from other countries with spaces, dashes, dots, brackets and 00", () => {
    expect(normalizeInternationalPhone(" +44 7700 900123 ")).toBe("+447700900123");
    expect(normalizeInternationalPhone("+1 (415) 555-2671")).toBe("+14155552671");
    expect(normalizeInternationalPhone("00971 50.123.4567")).toBe("+971501234567");
    for (const phone of ["+447700900123", "+14155552671", "+971501234567", "+6591234567", "+61412345678", "+4930123456"]) {
      expect(isValidInternationalPhone(phone)).toBe(true);
    }
  });

  it("does not apply country-specific rules outside India", () => {
    expect(isValidInternationalPhone("+1415555")).toBe(true);
    expect(isValidInternationalPhone("+44123")).toBe(true);
    expect(isValidInternationalPhone("+4407700900123")).toBe(true);
    expect(phoneFormatError("+44")).toBe("Enter a valid phone number, including the country code.");
  });

  it("rejects values that are not phone numbers", () => {
    expect(isValidInternationalPhone("")).toBe(false);
    expect(isValidInternationalPhone("07700900123")).toBe(false);
    expect(isValidInternationalPhone("+44")).toBe(false);
    expect(isValidInternationalPhone("+1")).toBe(false);
    expect(isValidInternationalPhone("+12")).toBe(false);
    expect(isValidInternationalPhone("+999")).toBe(false);
    expect(isValidInternationalPhone("+21")).toBe(false);
    expect(isValidInternationalPhone("+0123456789")).toBe(false);
    expect(isValidInternationalPhone("+4477009001234567")).toBe(false);
    expect(isValidInternationalPhone(normalizeInternationalPhone("+44 7700 abc"))).toBe(false);
  });
});

describe("phone countries", () => {
  it("lists each country once with a calling code", () => {
    expect(new Set(PHONE_COUNTRIES.map((item) => item.iso)).size).toBe(PHONE_COUNTRIES.length);
    expect(PHONE_COUNTRIES.every((item) => /^[1-9]\d{0,2}$/.test(item.dial))).toBe(true);
    expect(PHONE_COUNTRIES.length).toBeGreaterThan(200);
  });

  it("finds the country from a number, preferring the chosen one for shared codes", () => {
    expect(phoneCountryForNumber("+919876543210")?.iso).toBe("IN");
    expect(phoneCountryForNumber("+447700900123")?.iso).toBe("GB");
    expect(phoneCountryForNumber("+971501234567")?.iso).toBe("AE");
    expect(phoneCountryForNumber("+14165550123")?.iso).toBe("US");
    expect(phoneCountryForNumber("+14165550123", "CA")?.iso).toBe("CA");
    expect(phoneCountryForNumber("+14165550123", "GB")?.iso).toBe("US");
    expect(phoneCountryForNumber("+80012345678")).toBeUndefined();
  });

  it("guesses a country from a time zone", () => {
    expect(countryForTimeZone("Asia/Kolkata")).toBe("IN");
    expect(countryForTimeZone("Europe/London")).toBe("GB");
    expect(countryForTimeZone("America/Los_Angeles")).toBe("US");
    expect(countryForTimeZone("Australia/Sydney")).toBe("AU");
    expect(countryForTimeZone("Etc/UTC")).toBeUndefined();
  });
});

describe("phone number box", () => {
  it("stores the chosen code with the typed number, digits only", () => {
    expect(phoneValueFromInput("7700 900-123", country("GB"))).toEqual({ value: "+447700900123" });
    expect(phoneValueFromInput("50 123 4567", country("AE"))).toEqual({ value: "+971501234567" });
    expect(phoneValueFromInput("", country("GB"))).toEqual({ value: "" });
  });

  it("takes a pasted international number as complete and switches country", () => {
    expect(phoneValueFromInput("+44 7700 900123", country("IN"))).toMatchObject({ value: "+447700900123", country: { iso: "GB" } });
    expect(phoneValueFromInput("001 (415) 555-2671", country("IN"))).toMatchObject({ value: "+14155552671", country: { iso: "US" } });
    expect(phoneValueFromInput("+1 416 555 0123", country("CA"))).toMatchObject({ value: "+14165550123", country: { iso: "CA" } });
  });

  it("drops a leading 0 or a repeated 91 from Indian numbers, and never cuts a number short", () => {
    expect(phoneValueFromInput("098765 43210", country("IN"))).toEqual({ value: "+919876543210" });
    expect(phoneValueFromInput("91 98765 43210", country("IN"))).toEqual({ value: "+919876543210" });
    expect(phoneValueFromInput("+91 91 98765 43210", country("IN"))).toMatchObject({ value: "+919876543210" });
    const tooLong = phoneValueFromInput("98765432109999", country("IN")).value;
    expect(tooLong).toBe("+9198765432109999");
    expect(isValidInternationalPhone(tooLong)).toBe(false);
    const elevenDigits = phoneValueFromInput("98765 432101", country("IN")).value;
    expect(isValidInternationalPhone(elevenDigits)).toBe(false);
    expect(isValidInternationalPhone(phoneValueFromInput("1234567890123456789", country("AE")).value)).toBe(false);
  });

  it("drops the home trunk 0 where a country uses one, and keeps it elsewhere", () => {
    expect(phoneValueFromInput("07700 900123", country("GB")).value).toBe("+447700900123");
    expect(phoneValueFromInput("+44 (0)7700 900123", country("IN")).value).toBe("+447700900123");
    expect(phoneValueFromInput("050 123 4567", country("AE")).value).toBe("+971501234567");
    expect(phoneValueFromInput("06 1234 5678", country("IT")).value).toBe("+390612345678");
  });

  it("handles a full number typed one key at a time, never adding the code twice", () => {
    expect(typeKeys("+447700900123", "GB")).toEqual({ value: "+447700900123", country: "GB" });
    expect(typeKeys("+447700900123", "IN")).toEqual({ value: "+447700900123", country: "GB" });
    expect(typeKeys("0044 7700 900123", "IN")).toEqual({ value: "+447700900123", country: "GB" });
    expect(typeKeys("+1 415 555 0123", "IN")).toEqual({ value: "+14155550123", country: "US" });
    expect(typeKeys("+91 98765 43210", "GB")).toEqual({ value: "+919876543210", country: "IN" });
    expect(typeKeys("91 98765 43210", "IN")).toEqual({ value: "+919876543210", country: "IN" });
    expect(typeKeys("098765 43210", "IN")).toEqual({ value: "+919876543210", country: "IN" });
    expect(typeKeys("+", "IN").value).toBe("");
    expect(typeKeys("00", "IN").value).toBe("");
  });

  it("splits a stored value back into country and number", () => {
    expect(splitPhoneValue("+447700900123", country("IN"))).toMatchObject({ country: { iso: "GB" }, national: "7700900123" });
    expect(splitPhoneValue("", country("AE"))).toMatchObject({ country: { iso: "AE" }, national: "" });
    expect(splitPhoneValue("+80012345678", country("IN"))).toEqual({ country: undefined, national: "+80012345678" });
  });

  it("explains the format for the chosen country", () => {
    expect(phoneHint(country("IN"))).toMatch(/10 digits and start with 6–9/);
    expect(phoneHint(country("GB"))).toBe("Enter the number without the country code.");
    expect(phoneHint(undefined)).toMatch(/starting with \+/);
  });
});
