/** Tabs under the Account header. Add an entry here to add a tab. */
export type AccountTab = { href: string; label: string };

export const ACCOUNT_ROOT_HREF = "/account";

export const ACCOUNT_TABS: ReadonlyArray<AccountTab> = [
  { href: ACCOUNT_ROOT_HREF, label: "Profile" },
  { href: "/account/registrations", label: "Registrations" },
  { href: "/account/organisations", label: "Organisations" },
  { href: "/account/email-preferences", label: "Email preferences" },
  { href: "/account/notifications", label: "Notifications" },
  { href: "/account/connected-apps", label: "Connected apps" },
  { href: "/account/security", label: "Security" },
];

/**
 * Account → Speaking (docs/SPEAKER_PORTAL.md): shown after Registrations only
 * to people who are a programme speaker with a portal link on, so everyone
 * else sees no change.
 */
export const SPEAKING_TAB: AccountTab = { href: "/account/speaking", label: "Speaking" };

/** The tabs for one person: the speaking tab only when they have something under it. */
export function accountTabsFor(options: { speaking: boolean }): ReadonlyArray<AccountTab> {
  if (!options.speaking) return ACCOUNT_TABS;
  const at = ACCOUNT_TABS.findIndex((tab) => tab.href === "/account/registrations") + 1;
  return [...ACCOUNT_TABS.slice(0, at), SPEAKING_TAB, ...ACCOUNT_TABS.slice(at)];
}

/**
 * The root tab matches only /account itself; every other tab also matches
 * its nested paths (/account/security/anything).
 */
export function isAccountTabActive(pathname: string | null | undefined, href: string): boolean {
  if (!pathname) return false;
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  if (href === ACCOUNT_ROOT_HREF) return path === ACCOUNT_ROOT_HREF;
  return path === href || path.startsWith(`${href}/`);
}
