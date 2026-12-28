import { NextResponse, after } from "next/server";
import { revalidatePath } from "next/cache";
import { auth } from "@/lib/auth";
import { submitRsvpCore } from "@/lib/rsvpCore";
import { publicRsvpResult } from "@/lib/rsvpPublicResult";
import { readBoundedJson } from "@/lib/boundedBody";
import { refuseCrossSiteJsonMutation } from "@/lib/sameOriginGuard";
import { MAX_CHILDREN_PER_REGISTRATION, childRegistrationSchema, teamRegistrationIntentSchema, type ChildRegistration, type TeamRegistrationIntent } from "@/lib/validators";
import { flattenZodErrors } from "@/app/actions/utils";
import { withApiMonitoring } from "@/lib/apiMonitor";
import { getClientIpFromHeaders, recordGuestConfirmation, registrationRateLimit } from "@/lib/rateLimit";
import { visitSourceSchema } from "@/lib/pageAnalytics/normalize";
import { recordRegistrationSource } from "@/lib/pageAnalytics/record";
import { funnelTarget, type FormOutcome } from "@/lib/formAnalytics/normalize";
import { formOutcome, recordFormOutcome } from "@/lib/formAnalytics/record";

/**
 * 256 KiB: a long-text answer is at most 5,000 characters
 * (lib/registrationFields.ts), so this holds a dozen of them written entirely
 * in four-byte characters, or about fifty in Latin script.
 */
const MAX_RSVP_BODY_BYTES = 256 * 1024;

export const POST = withApiMonitoring("POST /api/rsvp", async (request: Request) => {
  // This handler acts on the session cookie, so a request another site
  // started is refused before any work (lib/sameOriginGuard.ts).
  const refused = refuseCrossSiteJsonMutation(request);
  if (refused) return refused;

  // Read at most the cap, before the rate-limit counters and the session lookup.
  const read = await readBoundedJson(request, MAX_RSVP_BODY_BYTES);
  if ("tooLarge" in read) {
    return NextResponse.json({ ok: false, error: "Registration request is too large." }, { status: 413, headers: { "Cache-Control": "no-store" } });
  }
  if (!("value" in read)) {
    return NextResponse.json({ ok: false, error: "Invalid JSON." }, { status: 400 });
  }
  const body: unknown = read.value;
  // Registration form use (docs/FEATURES.md, "Registration form"): a form on
  // the public event page marks its requests `funnel: true`, and how each one
  // ends is counted after the answer is sent. It never changes the answer.
  const tracked = funnelTarget(body);
  const countOutcome = (outcome: FormOutcome | (() => FormOutcome)) => {
    if (!tracked) return;
    const headers = request.headers;
    after(() => recordFormOutcome(tracked, outcome, headers));
  };

  const guestEmail = typeof body === "object" && body !== null && "guestEmail" in body && typeof (body as { guestEmail?: unknown }).guestEmail === "string"
    ? (body as { guestEmail: string }).guestEmail.trim().toLowerCase()
    : null;
  // Sign-up limits: `rsvpIp` per address, `rsvpEmail` per email (docs/SECURITY.md).
  // The daily cap per address has its own message and a longer Retry-After.
  // Each place counts: a parent with children takes 1 + children places (at most 11).
  const requestedChildren = typeof body === "object" && body !== null && Array.isArray((body as { children?: unknown }).children) ? (body as { children: unknown[] }).children.length : 0;
  const limit = await registrationRateLimit(getClientIpFromHeaders(request.headers), guestEmail, 1 + Math.min(MAX_CHILDREN_PER_REGISTRATION, requestedChildren));
  if (!limit.ok) {
    countOutcome("refusedLimited");
    return NextResponse.json({ ok: false, error: limit.message }, { status: 429, headers: { "Retry-After": String(limit.retryAfterSeconds), "Cache-Control": "no-store" } });
  }

  // Team events (docs/TEAMS.md): `team` says whether to create a team, join
  // one with a join-link token, or register solo. It is optional; without it
  // the registration is solo, which a teams-only event refuses.
  let team: TeamRegistrationIntent | undefined;
  const rawTeam = typeof body === "object" && body !== null && "team" in body ? (body as { team?: unknown }).team : undefined;
  if (rawTeam !== undefined && rawTeam !== null) {
    const parsedTeam = teamRegistrationIntentSchema.safeParse(rawTeam);
    if (!parsedTeam.success) {
      const fieldErrors = flattenZodErrors(parsedTeam.error);
      const first = Object.entries(fieldErrors).find(([key]) => key !== "_root" && key !== "mode")?.[1][0];
      countOutcome("refusedInvalid");
      return NextResponse.json(
        { ok: false, error: first ?? "Check the team details and try again.", fieldErrors: Object.fromEntries(Object.entries(fieldErrors).map(([key, value]) => [`team.${key}`, value])) },
        { status: 400 },
      );
    }
    team = parsedTeam.data;
  }

  // A parent's own children (docs/FEATURES.md, "Registering children"):
  // optional, web form only. Without `children` nothing changes.
  let children: ChildRegistration | undefined;
  const rawChildren = typeof body === "object" && body !== null && "children" in body ? (body as { children?: unknown }).children : undefined;
  if (rawChildren !== undefined && rawChildren !== null) {
    const parsedChildren = childRegistrationSchema.safeParse({
      children: rawChildren,
      guardianConsent: (body as { guardianConsent?: unknown }).guardianConsent ?? false,
    });
    if (!parsedChildren.success) {
      countOutcome("refusedInvalid");
      return NextResponse.json({ ok: false, error: parsedChildren.error.issues[0]?.message ?? "Check your children's names and try again." }, { status: 400 });
    }
    if (parsedChildren.data.children.length > 0) children = parsedChildren.data;
  }

  const session = await auth();
  const userId = session?.user?.id ?? null;

  const emailReport = { queuedEmail: false };
  const result = await submitRsvpCore(body, { userId, team, children, emailReport });
  countOutcome(() => formOutcome(result));
  // Count the mailbox only when an email was queued to the typed address (a
  // new ticket, or the notice a repeat gets at most every 15 minutes). The
  // report is not part of the result, so the answer is the same either way.
  if (result.ok && !userId && emailReport.queuedEmail) await recordGuestConfirmation(guestEmail);

  if (result.ok && result.data) {
    const orgSlug =
      typeof body === "object" &&
      body !== null &&
      "orgSlug" in body &&
      typeof (body as { orgSlug: unknown }).orgSlug === "string"
        ? (body as { orgSlug: string }).orgSlug
        : null;
    const eventSlug =
      typeof body === "object" &&
      body !== null &&
      "eventSlug" in body &&
      typeof (body as { eventSlug: unknown }).eventSlug === "string"
        ? (body as { eventSlug: string }).eventSlug
        : null;
    const eventInstanceId =
      typeof body === "object" &&
      body !== null &&
      "eventInstanceId" in body &&
      typeof (body as { eventInstanceId: unknown }).eventInstanceId === "string"
        ? (body as { eventInstanceId: string }).eventInstanceId
        : null;
    // Page visits (docs/FEATURES.md): credit a new registration to how the
    // visit began. Optional and best effort; it never changes the answer.
    const visit = typeof body === "object" && body !== null && "visit" in body ? visitSourceSchema.safeParse((body as { visit?: unknown }).visit) : null;
    if (visit?.success && orgSlug && eventSlug && !eventInstanceId && result.data.ticketToken) {
      const headers = request.headers;
      after(() => recordRegistrationSource({ orgSlug, eventSlug }, visit.data, headers));
    }
    if (orgSlug) {
      if (eventSlug) {
        revalidatePath(`/${orgSlug}/${eventSlug}`);
      }
      if (eventInstanceId) {
        revalidatePath(`/${orgSlug}/i/${eventInstanceId}`);
      }
      revalidatePath(`/${orgSlug}`);
    }
  }

  if (!result.ok) {
    // PASS_REQUIRED: the event registers only through its event group (docs/EVENT_GROUPS.md).
    return NextResponse.json(result, { status: result.code === "PASS_REQUIRED" ? 409 : 400 });
  }

  // Named fields only (lib/rsvpPublicResult.ts): never the
  // registration total, and a guest's ticket goes only to the email address.
  return NextResponse.json({ ok: true, data: publicRsvpResult(result.data, { signedIn: Boolean(userId) }) }, { headers: { "Cache-Control": "no-store" } });
});
