/**
 * The reply to a repeat registration on the group page (docs/EVENT_GROUPS.md,
 * "Lost passes"). It is the same whether or not a manage link was emailed
 * this time (at most one an hour, within the manage-link limits), so it says
 * nothing about recent requests for that address.
 */
export const EXISTING_BOOKING_REPLY = "This email is already registered for this group. We've emailed it a link to manage the booking, unless we sent one in the last hour: check that inbox.";
