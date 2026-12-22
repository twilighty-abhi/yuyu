/**
 * Instance branding: the name, logo and home page path a super-admin can set
 * (Super admin → Settings) so a self-hosted copy of Yuyu carries its own name.
 * With nothing saved, everything is exactly Yuyu's own branding. This module
 * has no server dependencies, so client components can import the types,
 * limits and validators.
 */

export const DEFAULT_INSTANCE_NAME = "Yuyu";
export const INSTANCE_NAME_MAX = 60;
export const HOME_PATH_MAX = 512;

/** Storage keys for an uploaded instance logo (a WebP derivative, lib/storage). */
export const INSTANCE_LOGO_KEY = /^instance\/instance-logos\/([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.webp$/i;

export type InstanceLogo = {
  /** Site-relative WebP delivery URL, for pages. */
  src: string;
  /** Site-relative PNG URL, for email clients and share images that can't show WebP. */
  pngPath: string;
};

/** What pages, emails and share cards render. Plain data, safe for client components. */
export type InstanceBranding = {
  /** The instance name; "Yuyu" when none is saved. */
  name: string;
  /** True when a super-admin saved a name or logo, so "powered by Yuyu" credits appear. */
  custom: boolean;
  /** Whether `name` is a saved name rather than the default. */
  customName: boolean;
  logo: InstanceLogo | null;
  /** Where `/` sends visitors instead of the marketing page; null shows the marketing page. */
  homePath: string | null;
};

/** The saved `InstanceSetting` columns; null means no row has been saved. */
export type InstanceBrandingRow = {
  instanceName: string | null;
  instanceLogoKey: string | null;
  instanceHomePath: string | null;
} | null;

export const INSTANCE_BRANDING_SELECT = {
  instanceName: true,
  instanceLogoKey: true,
  instanceHomePath: true,
} as const;

// Line breaks, tabs, other control characters and bidi overrides never belong in a name.
const UNSAFE_NAME_CHARACTERS = /[\u0000-\u001F\u007F-\u009F‎‏‪-‮⁦-⁩]/;

/** A trimmed, plain-text instance name within the limit, or null when it is not acceptable. */
export function parseInstanceName(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed || trimmed.length > INSTANCE_NAME_MAX || UNSAFE_NAME_CHARACTERS.test(trimmed)) return null;
  return trimmed;
}

/** Characters allowed in a home path: RFC 3986 path, query and fragment characters only. */
const HOME_PATH_CHARACTERS = /^[A-Za-z0-9\-._~!$&'()*+,;=:@/?#%]+$/;
/** Routes that are never a home page: framework assets and API endpoints. */
const RESERVED_HOME_PREFIXES = ["/api", "/_next"];

/**
 * The canonical home page path, or null when it is not acceptable. Only a
 * path on this site is allowed: it starts with a single `/`, has no scheme,
 * host, backslash, whitespace, control character or dot segment, and stays
 * that way after percent-decoding (so `/%2F/example.com` or `/%5C` can't
 * become a protocol-relative URL in a browser). `/` itself, with or without
 * a query or fragment, is refused because it would redirect to itself, and
 * so are `/api` and `/_next`.
 */
export function parseHomePath(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed || trimmed.length > HOME_PATH_MAX) return null;
  if (!HOME_PATH_CHARACTERS.test(trimmed)) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(trimmed);
  } catch {
    return null;
  }
  for (const candidate of [trimmed, decoded]) {
    if (!candidate.startsWith("/") || candidate.startsWith("//")) return null;
    if (/[\\\s\u0000-\u001F\u007F]/.test(candidate)) return null;
  }
  // Decoded text must not hide further encoding (double-encoded tricks).
  if (/%[0-9a-f]{2}/i.test(decoded)) return null;
  let url: URL;
  try {
    url = new URL(trimmed, "https://home.invalid");
  } catch {
    return null;
  }
  if (url.origin !== "https://home.invalid") return null;
  const pathOnly = trimmed.split(/[?#]/, 1)[0]!;
  const segments = decodeURIComponent(pathOnly).split("/");
  if (segments.some((segment) => segment === "." || segment === "..")) return null;
  if (url.pathname === "/" || pathOnly === "/") return null;
  const lowerPath = url.pathname.toLowerCase();
  if (RESERVED_HOME_PREFIXES.some((prefix) => lowerPath === prefix || lowerPath.startsWith(`${prefix}/`))) return null;
  return trimmed;
}

/** The logo for a saved storage key, or null when the key is not an instance logo. */
export function instanceLogoFromKey(key: string | null | undefined): InstanceLogo | null {
  const match = key ? INSTANCE_LOGO_KEY.exec(key) : null;
  if (!match) return null;
  const id = match[1]!.toLowerCase();
  return { src: `/api/uploads/instance/instance-logos/${id}.webp`, pngPath: `/api/instance-logo/${id}.png` };
}

/**
 * Saved columns → what to render. Nothing saved gives exactly Yuyu's own
 * branding. Unsafe saved values (edited in the database, or saved by an older
 * rule) are dropped rather than rendered.
 */
export function resolveInstanceBranding(row: InstanceBrandingRow): InstanceBranding {
  const savedName = parseInstanceName(row?.instanceName);
  const logo = instanceLogoFromKey(row?.instanceLogoKey);
  return {
    name: savedName ?? DEFAULT_INSTANCE_NAME,
    custom: Boolean(savedName || logo),
    customName: Boolean(savedName),
    logo,
    homePath: parseHomePath(row?.instanceHomePath),
  };
}

export const DEFAULT_INSTANCE_BRANDING: InstanceBranding = Object.freeze(resolveInstanceBranding(null)) as InstanceBranding;

/** Cache shared by the server loader (lib/instanceBrandingSettings.ts) and synchronous readers such as email templates. */
export const INSTANCE_BRANDING_STATE_KEY = Symbol.for("yuyu.instanceBranding");

export type InstanceBrandingState = { value?: InstanceBranding; expiresAt: number };

export function instanceBrandingState(): InstanceBrandingState {
  const store = globalThis as typeof globalThis & { [INSTANCE_BRANDING_STATE_KEY]?: InstanceBrandingState };
  store[INSTANCE_BRANDING_STATE_KEY] ??= { expiresAt: 0 };
  return store[INSTANCE_BRANDING_STATE_KEY]!;
}

/**
 * The last branding this process loaded, without waiting: for synchronous
 * email templates. Callers that send email load it first (the outbox batch
 * does); before any load it is the default.
 */
export function peekInstanceBranding(): InstanceBranding {
  return instanceBrandingState().value ?? DEFAULT_INSTANCE_BRANDING;
}
