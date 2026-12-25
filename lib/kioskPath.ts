/**
 * Venue check-in stations (`/{org}/{event}/check-in`) and "Now and next"
 * screens (`/{org}/{event}/now`) run as kiosks with no site chrome.
 *
 * `g` and `i` are not event slugs (RESERVED_EVENT_SLUGS in lib/slug.ts): they hold
 * event group pages (`/{org}/g/{groupSlug}`) and series dates
 * (`/{org}/i/{instanceId}`), so a group or date whose own segment happens to
 * be `now` or `check-in` keeps its organiser header and footer.
 */
export function isKioskPath(pathname: string) {
  return /^\/[^/]+\/(?!(?:g|i)\/)[^/]+\/(?:check-in|now)\/?$/.test(pathname);
}
