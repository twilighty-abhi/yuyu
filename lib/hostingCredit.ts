import { safeHttpUrl } from "@/lib/safeHttpUrl";

/**
 * The "Hosted on" credit shown on the About page and in the site and event
 * footers. Super-admins can change or hide it (Super admin → Settings); with
 * nothing saved, these defaults apply. This module is the only place the
 * default provider is named. It has no server dependencies, so client
 * components can import the types and defaults.
 */
export const DEFAULT_HOSTING_CREDIT = {
  name: "IdliStack",
  url: "https://idlistack.com",
  /** Built-in logo in /public/brand, shown only for the default provider. */
  logo: { src: "/brand/idlistack-logo-black.png", darkSrc: "/brand/idlistack-logo-white.png", width: 134, height: 48 },
  description: [
    "This copy of Yuyu runs on IdliStack, digital infrastructure that hosts and runs powerful open-source tools with just one click.",
    "No servers to manage, no deployment struggles, just affordable software without tiered limits.",
  ],
} as const;

export const HOSTING_CREDIT_NAME_MAX = 60;
export const HOSTING_CREDIT_URL_MAX = 2048;
export const HOSTING_CREDIT_DESCRIPTION_MAX = 300;

export type HostingCreditLogo = { src: string; darkSrc: string; width: number; height: number };

/** What the public pages render. Plain data, safe to pass to client components. */
export type HostingCredit =
  | { enabled: false }
  | { enabled: true; name: string; url: string | null; logo: HostingCreditLogo | null; description: string[] };

/** The saved `InstanceSetting` columns; null means no row has been saved. */
export type HostingCreditRow = {
  hostingCreditEnabled: boolean;
  hostingCreditName: string | null;
  hostingCreditUrl: string | null;
  hostingCreditDescription: string | null;
  hostingCreditShowLogo: boolean;
} | null;

export const HOSTING_CREDIT_SELECT = {
  hostingCreditEnabled: true,
  hostingCreditName: true,
  hostingCreditUrl: true,
  hostingCreditDescription: true,
  hostingCreditShowLogo: true,
} as const;

// Line breaks, tabs and other control characters are never part of a name or a sentence.
const CONTROL_CHARACTERS = /[\u0000-\u001F\u007F]/;

/** A provider name or description: plain text, no control characters. */
export function isPlainHostingCreditText(value: string) {
  return !CONTROL_CHARACTERS.test(value);
}

/**
 * The canonical provider link, or null when it is not acceptable: absolute
 * `https:` only (through `safeHttpUrl`), a host, no credentials, whitespace
 * or control characters, and within the length limit.
 */
export function parseHostingCreditUrl(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed || trimmed.length > HOSTING_CREDIT_URL_MAX || /[\s\u0000-\u001F\u007F]/.test(trimmed)) return null;
  const href = safeHttpUrl(trimmed);
  if (!href) return null;
  const url = new URL(href);
  if (url.protocol !== "https:" || !url.hostname || url.username || url.password) return null;
  return href.length <= HOSTING_CREDIT_URL_MAX ? href : null;
}

/** Whether a saved name means "a provider other than the default". */
export function isCustomHostingProviderName(name: string | null | undefined) {
  const trimmed = name?.trim();
  return Boolean(trimmed) && trimmed !== DEFAULT_HOSTING_CREDIT.name;
}

/**
 * Saved columns → what to render. Nothing saved gives exactly the default
 * credit. A custom provider never inherits the default link or logo: without
 * a saved link its name is plain text, and it never shows a logo (only the
 * default provider has a built-in one, and arbitrary image URLs are not
 * accepted). Unsafe saved values are dropped rather than rendered.
 */
export function resolveHostingCredit(row: HostingCreditRow): HostingCredit {
  if (row && !row.hostingCreditEnabled) return { enabled: false };
  const savedName = row?.hostingCreditName?.trim();
  const custom = isCustomHostingProviderName(savedName) && isPlainHostingCreditText(savedName!);
  const name = custom ? savedName!.slice(0, HOSTING_CREDIT_NAME_MAX) : DEFAULT_HOSTING_CREDIT.name;
  const savedUrl = parseHostingCreditUrl(row?.hostingCreditUrl);
  const url = savedUrl ?? (custom ? null : DEFAULT_HOSTING_CREDIT.url);
  const showLogo = row?.hostingCreditShowLogo ?? true;
  const logo = !custom && showLogo ? { ...DEFAULT_HOSTING_CREDIT.logo } : null;
  const savedDescription = row?.hostingCreditDescription?.trim();
  const description = savedDescription && isPlainHostingCreditText(savedDescription)
    ? [savedDescription.slice(0, HOSTING_CREDIT_DESCRIPTION_MAX)]
    : custom ? [`This copy of Yuyu runs on ${name}.`] : [...DEFAULT_HOSTING_CREDIT.description];
  return { enabled: true, name, url, logo, description };
}
