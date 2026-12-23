"use client";

import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ClipboardEvent, type KeyboardEvent, type RefObject } from "react";
import * as Popover from "@radix-ui/react-popover";
import { Check, ChevronDown } from "lucide-react";
import { controlClasses } from "@/components/ui/styles";
import { cn } from "@/lib/cn";
import { isInternationalText, phoneHint, phoneValueFromInput, splitPhoneValue } from "@/lib/phoneInput";
import { DEFAULT_PHONE_COUNTRY, PHONE_COUNTRIES, countryFlag, countryForTimeZone, phoneCountry, phoneCountryForNumber, type PhoneCountry } from "@/lib/phoneCountries";

const subscribeNever = () => () => {};

/** The country of the visitor's own time zone, once hydrated (null on the server). */
function useVisitorCountry() {
  return useSyncExternalStore(
    subscribeNever,
    () => countryForTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone) ?? null,
    () => null,
  );
}

const fold = (text: string) => text.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

function filterCountries(query: string) {
  const q = fold(query.trim());
  if (!q) return PHONE_COUNTRIES;
  const digits = q.replace(/^\+/, "");
  if (/^\d+$/.test(digits)) {
    return PHONE_COUNTRIES.filter((country) => country.dial.startsWith(digits)).sort((a, b) => a.dial.length - b.dial.length);
  }
  const starts = PHONE_COUNTRIES.filter((country) => fold(country.name).startsWith(q) || country.iso.toLowerCase() === q);
  const contains = PHONE_COUNTRIES.filter((country) => !starts.includes(country) && fold(country.name).includes(q));
  return [...starts, ...contains];
}

function CountryCodePicker({ country, fieldLabel, onPick, focusAfterPick, invalid, disabled }: {
  country: PhoneCountry | undefined;
  /** The phone field's label, so the button and popover say which field they belong to. */
  fieldLabel?: string;
  onPick: (country: PhoneCountry) => void;
  /** Where focus goes once a country is chosen (Escape returns it to the button). */
  focusAfterPick: RefObject<HTMLElement | null>;
  invalid?: boolean;
  disabled?: boolean;
}) {
  const baseId = useId();
  const listId = `${baseId}-list`;
  const searchId = `${baseId}-search`;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const results = useMemo(() => filterCountries(query), [query]);
  const listRef = useRef<HTMLUListElement>(null);
  const justPicked = useRef(false);
  const activeCountry = results[Math.min(active, results.length - 1)];

  useEffect(() => {
    if (!open || !activeCountry) return;
    listRef.current?.querySelector<HTMLElement>(`[data-iso="${activeCountry.iso}"]`)?.scrollIntoView({ block: "nearest" });
  }, [open, activeCountry]);

  function openChange(next: boolean) {
    setOpen(next);
    if (next) {
      setQuery("");
      setActive(Math.max(0, PHONE_COUNTRIES.findIndex((item) => item.iso === country?.iso)));
    }
  }

  function choose(next: PhoneCountry) {
    justPicked.current = true;
    onPick(next);
    setOpen(false);
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      setActive((current) => Math.min(Math.max(0, Math.min(current, results.length - 1) + step), Math.max(0, results.length - 1)));
    } else if (event.key === "PageDown" || event.key === "PageUp") {
      event.preventDefault();
      const step = event.key === "PageDown" ? 8 : -8;
      setActive((current) => Math.min(Math.max(0, current + step), Math.max(0, results.length - 1)));
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (activeCountry) choose(activeCountry);
    }
  }

  const forField = fieldLabel ? ` for ${fieldLabel}` : "";
  const label = `Country code${forField}: ${country ? `${country.name} +${country.dial}` : "other"}`;
  return (
    <Popover.Root open={open} onOpenChange={openChange}>
      <Popover.Trigger asChild>
        <button
          type="button"
          disabled={disabled}
          aria-label={label}
          data-phone-country={country?.iso ?? ""}
          className={cn(controlClasses, "flex w-auto shrink-0 items-center gap-1.5 px-3 text-left", invalid && "border-danger-fg")}
        >
          {country ? <span aria-hidden className="text-lg leading-none">{countryFlag(country.iso)}</span> : null}
          <span aria-hidden className="tabular-nums">{country ? `+${country.dial}` : "+"}</span>
          <ChevronDown aria-hidden className="size-4 shrink-0 text-ink-muted" />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          align="start"
          sideOffset={6}
          collisionPadding={16}
          aria-label={`Choose country code${forField}`}
          onCloseAutoFocus={(event) => {
            if (!justPicked.current) return;
            justPicked.current = false;
            event.preventDefault();
            focusAfterPick.current?.focus();
          }}
          className="z-[60] flex w-[min(20rem,calc(100vw-2rem))] flex-col gap-1.5 rounded-lg border border-line bg-canvas p-1.5 text-ink shadow-float"
        >
          <label htmlFor={searchId} className="sr-only">Search countries or calling codes</label>
          <input
            id={searchId}
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={activeCountry ? `${listId}-${activeCountry.iso}` : undefined}
            autoComplete="off"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActive(0);
            }}
            onKeyDown={onKeyDown}
            placeholder="Search country or code"
            className={cn(controlClasses, "py-2")}
          />
          <ul ref={listRef} id={listId} role="listbox" aria-label="Countries" className="max-h-[min(18rem,40vh)] overflow-y-auto overscroll-contain">
            {results.map((item, index) => (
              <li
                key={item.iso}
                id={`${listId}-${item.iso}`}
                data-iso={item.iso}
                role="option"
                aria-selected={item === activeCountry}
                onMouseDown={(event) => event.preventDefault()}
                onMouseMove={() => setActive(index)}
                onClick={() => choose(item)}
                className={cn("flex min-h-10 cursor-pointer select-none items-center gap-2.5 rounded-md px-3 py-2 text-body-ui", item === activeCountry && "bg-emphasis")}
              >
                <span aria-hidden className="text-lg leading-none">{countryFlag(item.iso)}</span>
                <span className="min-w-0 flex-1 truncate">{item.name}</span>
                <span className="shrink-0 tabular-nums text-ink-muted">+{item.dial}</span>
                {item.iso === country?.iso ? (
                  <>
                    <Check aria-hidden className="size-4 shrink-0" />
                    <span className="sr-only">(current)</span>
                  </>
                ) : <span aria-hidden className="size-4 shrink-0" />}
              </li>
            ))}
          </ul>
          {results.length === 0 ? <p className="px-3 py-2 text-caption text-ink-muted">No country matches.</p> : null}
          <p className="sr-only" aria-live="polite">{query ? `${results.length} ${results.length === 1 ? "country" : "countries"} found` : ""}</p>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

export type PhoneNumberInputProps = {
  id?: string;
  /** E.164 ("+447700900123") or "" for no number. */
  value: string;
  onChange: (value: string) => void;
  required?: boolean;
  disabled?: boolean;
  placeholder?: string;
  autoComplete?: string;
  /** Starting country (ISO code) for an empty value; otherwise the visitor's time zone, then India. */
  defaultCountry?: string;
  "aria-invalid"?: boolean;
  "aria-describedby"?: string;
  /** The field's visible label, used to name the country-code button ("Country code for Phone"). */
  fieldLabel?: string;
};

/**
 * Phone number with a searchable country-code picker. The value is always
 * E.164 (or ""); the hint follows the chosen country. While someone types,
 * the box keeps exactly what they typed (the draft), so "+44 7700…" or
 * "0044…" entered one key at a time works like a paste: the calling code
 * picks the country and is never added twice. On blur the box shows the
 * number after the code. No `maxLength` on the digits: a wrong length shows
 * a validation message instead of being cut short. Works inside `Field`,
 * which passes the id, `aria-*` and `required` props.
 */
export function PhoneNumberInput({ id, value, onChange, required, disabled, placeholder, autoComplete = "tel-national", defaultCountry, "aria-invalid": invalid, "aria-describedby": describedBy, fieldLabel }: PhoneNumberInputProps) {
  const generatedId = useId();
  const inputId = id ?? generatedId;
  const hintId = `${inputId}-phone-hint`;
  const inputRef = useRef<HTMLInputElement>(null);
  const visitorCountry = useVisitorCountry();
  const [picked, setPicked] = useState<string | null>(null);
  const chosen = phoneCountry(picked) ?? phoneCountry(defaultCountry) ?? phoneCountry(visitorCountry) ?? phoneCountry(DEFAULT_PHONE_COUNTRY)!;
  const { country, national } = splitPhoneValue(value, chosen);
  /** What was typed, kept while it still produces `value` (a change from outside drops it). */
  const [draft, setDraft] = useState<{ text: string; value: string } | null>(null);
  const shown = draft && draft.value === value ? draft.text : national;
  // While "+4…" is typed and no code is recognisable yet, say so instead of showing the old country.
  const shownCountry = isInternationalText(shown) && !(value && phoneCountryForNumber(value, country?.iso)) ? undefined : country;

  function update(text: string) {
    const next = phoneValueFromInput(text, country);
    if (next.country) setPicked(next.country.iso);
    setDraft({ text, value: next.value });
    onChange(next.value);
  }

  function onPaste(event: ClipboardEvent<HTMLInputElement>) {
    const pasted = event.clipboardData.getData("text");
    if (!pasted) return;
    // A pasted complete number replaces the box; anything else goes in at the cursor.
    event.preventDefault();
    const target = event.currentTarget;
    const trimmed = pasted.trim();
    if (isInternationalText(trimmed)) return update(trimmed);
    const start = target.selectionStart ?? target.value.length;
    const end = target.selectionEnd ?? target.value.length;
    update(`${target.value.slice(0, start)}${trimmed}${target.value.slice(end)}`);
  }

  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <div className="flex min-w-0 gap-2">
        <CountryCodePicker
          country={shownCountry}
          invalid={invalid}
          disabled={disabled}
          fieldLabel={fieldLabel}
          focusAfterPick={inputRef}
          onPick={(next) => {
            setPicked(next.iso);
            setDraft(null);
            // Digits after an unlisted code belong to that code, so they don't carry over.
            onChange(country && national ? phoneValueFromInput(national, next).value : "");
          }}
        />
        <input
          ref={inputRef}
          id={inputId}
          type="tel"
          inputMode="tel"
          autoComplete={autoComplete}
          value={shown}
          maxLength={32}
          onChange={(event) => update(event.target.value)}
          onBlur={() => setDraft(null)}
          onPaste={onPaste}
          placeholder={placeholder ?? "Phone number"}
          required={required}
          disabled={disabled}
          aria-invalid={invalid || undefined}
          aria-describedby={[describedBy, hintId].filter(Boolean).join(" ")}
          className={cn(controlClasses, "min-w-0 flex-1")}
        />
      </div>
      <p id={hintId} className="text-caption text-ink-muted">{phoneHint(shownCountry)}</p>
    </div>
  );
}
