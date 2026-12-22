/**
 * The reply to a repeat registration on the group page (docs/EVENT_GROUPS.md,
 * "Lost passes"). It says a manage link was emailed only when one was.
 */
export function existingBookingMessage(linkSent: boolean): string {
  return linkSent
    ? "This email is already registered for this group. We've emailed a link to manage the booking."
    : "This email is already registered for this group. No new link was sent just now, because manage links are limited to protect the inbox: check that inbox for an earlier one, or try again in an hour.";
}
