import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { readBoundedJson } from "@/lib/boundedBody";
import { refuseCrossSiteJsonMutation } from "@/lib/sameOriginGuard";
import { withApiMonitoring } from "@/lib/apiMonitor";
import { getClientIpFromHeaders, recordGuestConfirmation, registrationRateLimit } from "@/lib/rateLimit";
import { reportOpsAlert } from "@/lib/opsAlerts";
import { REGISTRATION_BUSY_MESSAGE } from "@/lib/transactionBusy";
import { isDoorKeyShape } from "@/lib/doorRegistrationKey";
import { DOOR_ENDED, DOOR_FULL, DOOR_LINK_UNKNOWN, doorRegistrationInputSchema, registerAtDoor } from "@/lib/core/standaloneWalkIns";

/**
 * Registration through an event's door registration link (docs/FEATURES.md,
 * "On-the-spot registration"). Public and signed-out: the door key in the
 * body is the capability. Same-origin JSON only, capped at 64 KiB, and
 * limited per client address (`rsvpIp`, `doorRegistrationIpHourly`,
 * `doorRegistrationIpDaily`), per mailbox (`rsvpEmail` and its longer caps)
 * and per door link (`doorRegistrationKeyHourly`, `doorRegistrationKeyDaily`,
 * which count only registrations made), with or without an email, before
 * the key is looked up. An unknown, malformed, replaced or turned-off
 * key, another event's key and an event that isn't live share one 404. The
 * key is never logged or echoed. Without an email the answer carries the
 * new ticket token, the guest's own ticket; with an email it is always
 * `{ ticketToken: null, emailed: true }` and the ticket goes only to that
 * address, so the answer says nothing about it.
 */
const MAX_BODY_BYTES = 64 * 1024;
const noStore = { "Cache-Control": "no-store" };
const DOOR_MAILBOX_LIMIT_MESSAGE = "Too many registrations for this email for now. Leave the email empty to get your ticket on screen, or ask at the registration desk.";

export const POST = withApiMonitoring("POST /api/door-registration", async (request: Request) => {
  const refused = refuseCrossSiteJsonMutation(request);
  if (refused) return refused;
  const read = await readBoundedJson(request, MAX_BODY_BYTES);
  if ("tooLarge" in read) return NextResponse.json({ ok: false, error: "Registration request is too large." }, { status: 413, headers: noStore });
  if (!("value" in read)) return NextResponse.json({ ok: false, error: "Invalid JSON." }, { status: 400, headers: noStore });
  const body = read.value;
  const email = typeof body === "object" && body !== null && typeof (body as { email?: unknown }).email === "string" ? (body as { email: string }).email.trim().toLowerCase() : null;
  // Door limits apply with or without an email: this address's attempts per
  // hour and per day, and whether the link still has room. The link's count
  // itself rises only when a registration is made (registerAtDoor).
  const rawKey = typeof body === "object" && body !== null ? (body as { key?: unknown }).key : null;
  const doorKey = typeof rawKey === "string" && isDoorKeyShape(rawKey.trim()) ? rawKey.trim() : null;
  const limit = await registrationRateLimit(getClientIpFromHeaders(request.headers), email || null, 1, { doorKey });
  if (!limit.ok) {
    // An address first going over its door caps (a venue on one network, or
    // one client hammering): tell the operators once, without the address.
    if (limit.firstOver) {
      reportOpsAlert({
        level: "warning",
        source: "registration",
        title: `One network reached its door registration limit for the ${limit.window}: its guests are sent to the desk until the window ends`,
        context: { window: limit.window },
      });
    }
    // The door form has no signed-in path, so the mailbox answer names the ways through that exist here.
    const error = limit.window === "mailbox" ? DOOR_MAILBOX_LIMIT_MESSAGE : limit.message;
    return NextResponse.json({ ok: false, error }, { status: 429, headers: { "Retry-After": String(limit.retryAfterSeconds), ...noStore } });
  }
  const parsed = doorRegistrationInputSchema.safeParse(body);
  if (!parsed.success) {
    const message = parsed.error.issues.find((issue) => typeof issue.message === "string" && /^(Enter|Keep)/.test(issue.message))?.message;
    return NextResponse.json({ ok: false, error: message ?? "Check your details and try again." }, { status: 400, headers: noStore });
  }
  const emailReport = { queuedEmail: false };
  const outcome = await registerAtDoor(parsed.data, undefined, emailReport);
  switch (outcome.state) {
    case "registered":
      revalidatePath(`/${parsed.data.orgSlug}/${parsed.data.eventSlug}`);
      return NextResponse.json({ ok: true, data: { ticketToken: outcome.ticketToken, emailed: false } }, { headers: noStore });
    case "emailed":
      // Also for an address that already held a registration (nothing changed then); revalidating either way keeps the answers alike.
      // The mailbox is counted only when a ticket email was queued; the answer is the same either way.
      if (emailReport.queuedEmail) await recordGuestConfirmation(parsed.data.email);
      revalidatePath(`/${parsed.data.orgSlug}/${parsed.data.eventSlug}`);
      return NextResponse.json({ ok: true, data: { ticketToken: null, emailed: true } }, { headers: noStore });
    case "unknown":
      return NextResponse.json({ ok: false, error: DOOR_LINK_UNKNOWN }, { status: 404, headers: noStore });
    case "not-yet":
      return NextResponse.json({ ok: false, error: "Door registration hasn't opened yet.", opensAt: outcome.opensAt.toISOString() }, { status: 409, headers: noStore });
    case "ended":
      return NextResponse.json({ ok: false, error: DOOR_ENDED }, { status: 409, headers: noStore });
    case "full":
      return NextResponse.json({ ok: false, error: DOOR_FULL }, { status: 409, headers: noStore });
    case "busy":
      return NextResponse.json({ ok: false, error: REGISTRATION_BUSY_MESSAGE }, { status: 503, headers: { "Retry-After": "5", ...noStore } });
    case "invalid":
      return NextResponse.json({ ok: false, error: outcome.error }, { status: 400, headers: noStore });
  }
});
