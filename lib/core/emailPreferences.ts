import "server-only";

import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { OPT_OUT_CATEGORIES, ORGANISATION_WIDE_CATEGORIES, isOptOutCategory } from "@/lib/email/categories";
import { emailKey, emailKeysConfigured, isEmailKeyShape, normaliseEmailAddress } from "@/lib/email/emailKey";
import { readUnsubscribeToken, type UnsubscribeScope } from "@/lib/email/unsubscribeToken";
import { z } from "@/lib/zod";

/*
 * Changing email preferences (docs/EMAIL_PREFERENCES.md). Shared by the
 * one-click route (`POST /api/email/unsubscribe`), the preferences page
 * (`/email/preferences/:token`) and Account → Email preferences. Every change is keyed by
 * an email key (an HMAC of the address), never by the address, and is
 * idempotent: opting out twice, or opting out after the organisation or
 * event was deleted, leaves the same state and reports the same result.
 *
 * Nothing here is audited: the actor is an anonymous recipient, and an audit
 * row tying an organisation to an email key would add nothing an operator
 * needs. Tokens and keys are never logged.
 */

type Client = Prisma.TransactionClient | typeof prisma;

function validScope(scope: UnsubscribeScope): boolean {
  if (!isEmailKeyShape(scope.emailKey) || !isOptOutCategory(scope.category) || !scope.organisationId) return false;
  return !(scope.eventId && ORGANISATION_WIDE_CATEGORIES.includes(scope.category));
}

/**
 * Records an opt-out for this scope. A repeat is a no-op (one row per scope,
 * enforced by the partial unique indexes). An event that does not belong to
 * the organisation, or an organisation or event deleted meanwhile, records
 * nothing: there is no mail left to stop.
 */
export async function optOutOfEmail(scope: UnsubscribeScope, client: Client = prisma): Promise<void> {
  if (!validScope(scope)) throw new Error("Invalid email preference scope.");
  if (scope.eventId) {
    const event = await client.event.findFirst({ where: { id: scope.eventId, organisationId: scope.organisationId }, select: { id: true } });
    if (!event) return;
  }
  // Unsubscribing from an organisation's announcements ends following it
  // (docs/FOLLOWERS.md): the follow exists only to send those emails.
  if (scope.category === "org_announcements") {
    await client.organisationFollower.deleteMany({ where: { organisationId: scope.organisationId, emailKey: scope.emailKey } });
  }
  try {
    // ON CONFLICT DO NOTHING without a target covers both partial unique indexes.
    await client.emailPreference.createMany({
      data: [{ emailKey: scope.emailKey, organisationId: scope.organisationId, eventId: scope.eventId, category: scope.category }],
      skipDuplicates: true,
    });
  } catch (error) {
    // The organisation or event was deleted after the check above.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2003") return;
    throw error;
  }
}

/**
 * Removes the opt-out for exactly this scope (an organisation-wide opt-out
 * stays when one event is resubscribed). For `org_announcements` this does not
 * restore a follow that the opt-out ended: following again happens from the
 * organisation's page (which also removes the opt-out).
 */
export async function resubscribeToEmail(scope: UnsubscribeScope, client: Client = prisma): Promise<void> {
  if (!validScope(scope)) throw new Error("Invalid email preference scope.");
  await client.emailPreference.deleteMany({
    where: { emailKey: scope.emailKey, organisationId: scope.organisationId, category: scope.category, eventId: scope.eventId },
  });
}

/**
 * `endedFollow` is true for an organisation-announcements token: that opt-out
 * also ends following the organisation, so the answer says so. It depends on
 * the token's category only, never on whether a follow existed.
 */
export type UnsubscribeResult = { ok: true; endedFollow: boolean } | { ok: false };

/**
 * One-click unsubscribe (RFC 8058): opts the token's recipient out of the
 * token's scope (the event's messages for event email, the organisation's
 * for organisation-wide email). The same `{ ok: true }` for every valid
 * token of a category, whether or not anything changed; `{ ok: false }` for anything that
 * is not a token this instance issued.
 */
export async function unsubscribeWithToken(token: unknown, client: Client = prisma): Promise<UnsubscribeResult> {
  // Without the key no token was ever issued here.
  if (!emailKeysConfigured()) return { ok: false };
  const content = readUnsubscribeToken(token);
  if (!content) return { ok: false };
  await optOutOfEmail({ emailKey: content.emailKey, organisationId: content.organisationId, eventId: content.eventId, category: content.category }, client);
  return { ok: true, endedFollow: content.category === "org_announcements" };
}

/*
 * Part 2: the preferences page (`/email/preferences/:token`) and Account →
 * Email preferences. Two scopes are offered:
 *
 * - "event": the event the email was about, for the token's category.
 * - "organisation": every email of the organisation a person can opt out
 *   of, so one organisation-wide row per opt-out category ("Stop all emails
 *   from …"). Resubscribing removes those rows and leaves event rows alone.
 *
 * Essential mail (tickets, registration status, account mail) is never
 * affected, whatever is chosen here.
 */

/** Whether an organisation's emails are stopped: every opt-out category, some, or none. */
export type OrganisationOptOutState = "subscribed" | "partial" | "stopped";

function organisationState(categories: ReadonlySet<string>): OrganisationOptOutState {
  const stopped = OPT_OUT_CATEGORIES.filter((category) => categories.has(category)).length;
  if (stopped === 0) return "subscribed";
  return stopped === OPT_OUT_CATEGORIES.length ? "stopped" : "partial";
}

/**
 * Opts an address out of every opt-out category for the whole organisation,
 * in one statement (so all or none), idempotently. An organisation deleted
 * meanwhile records nothing. Like any `org_announcements` opt-out, it also
 * ends following the organisation (docs/FOLLOWERS.md), in the same
 * transaction.
 */
export async function optOutOfOrganisation(input: { emailKey: string; organisationId: string }): Promise<void> {
  if (!isEmailKeyShape(input.emailKey) || !input.organisationId) throw new Error("Invalid email preference scope.");
  try {
    await prisma.$transaction([
      prisma.organisationFollower.deleteMany({ where: { organisationId: input.organisationId, emailKey: input.emailKey } }),
      prisma.emailPreference.createMany({
        data: OPT_OUT_CATEGORIES.map((category) => ({ emailKey: input.emailKey, organisationId: input.organisationId, eventId: null, category })),
        skipDuplicates: true,
      }),
    ]);
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2003") return;
    throw error;
  }
}

/** Removes the organisation-wide opt-outs of every category; event opt-outs stay. */
export async function resubscribeToOrganisation(input: { emailKey: string; organisationId: string }): Promise<void> {
  if (!isEmailKeyShape(input.emailKey) || !input.organisationId) throw new Error("Invalid email preference scope.");
  await prisma.emailPreference.deleteMany({ where: { emailKey: input.emailKey, organisationId: input.organisationId, eventId: null } });
}

/** What `/email/preferences/:token` shows: names and switches only, never the address, key or ids. */
export type TokenPreferencesView = {
  organisationName: string;
  /**
   * The event the email was about, or null for organisation-wide mail or an
   * event deleted since. `coveredByOrganisation` is true when an
   * organisation-wide opt-out of the token's category already stops the
   * event's emails (whatever the other categories), as delivery does.
   */
  event: { title: string; optedOut: boolean; coveredByOrganisation: boolean } | null;
  organisation: OrganisationOptOutState;
};

type TokenScopeContent = UnsubscribeScope;

async function viewForScope(content: TokenScopeContent, client: Client = prisma): Promise<TokenPreferencesView | null> {
  const organisation = await client.organisation.findUnique({ where: { id: content.organisationId }, select: { name: true } });
  if (!organisation) return null;
  const [event, rows] = await Promise.all([
    content.eventId
      ? client.event.findFirst({ where: { id: content.eventId, organisationId: content.organisationId }, select: { id: true, title: true } })
      : Promise.resolve(null),
    client.emailPreference.findMany({
      where: { emailKey: content.emailKey, organisationId: content.organisationId, OR: content.eventId ? [{ eventId: null }, { eventId: content.eventId }] : [{ eventId: null }] },
      select: { eventId: true, category: true },
    }),
  ]);
  const organisationCategories = new Set(rows.filter((row) => row.eventId === null).map((row) => row.category));
  return {
    organisationName: organisation.name,
    event: event
      ? {
          title: event.title,
          optedOut: rows.some((row) => row.eventId === event.id && row.category === content.category),
          coveredByOrganisation: organisationCategories.has(content.category),
        }
      : null,
    organisation: organisationState(organisationCategories),
  };
}

function tokenContent(token: unknown): TokenScopeContent | null {
  if (!emailKeysConfigured()) return null;
  const content = readUnsubscribeToken(token);
  return content ? { emailKey: content.emailKey, organisationId: content.organisationId, eventId: content.eventId, category: content.category } : null;
}

/**
 * The preferences page's state for a token, or null when the token is not
 * one this instance issued or its organisation no longer exists. Read-only:
 * opening the page (or a link scanner opening it) changes nothing.
 */
export async function loadPreferencesForToken(token: unknown): Promise<TokenPreferencesView | null> {
  const content = tokenContent(token);
  return content ? viewForScope(content) : null;
}

export const preferenceChangeSchema = z
  .object({
    scope: z.enum(["event", "organisation"]),
    subscribed: z.boolean(),
  })
  .strict();

export type PreferenceChangeResult = { ok: true; view: TokenPreferencesView } | { ok: false; error: string };

const INVALID_LINK = "This link is not valid. Use the link in a recent email from the organiser.";

/**
 * A change made on the preferences page: stop or restart the event's emails
 * (the token's category) or all of the organisation's. The token is the only
 * authorisation, and only ever changes its own address's preferences for
 * its own organisation. Idempotent; answers with the new state.
 */
export async function changePreferenceWithToken(token: unknown, input: unknown): Promise<PreferenceChangeResult> {
  const content = tokenContent(token);
  if (!content) return { ok: false, error: INVALID_LINK };
  const parsed = preferenceChangeSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Choose what to change." };
  const { scope, subscribed } = parsed.data;
  if (scope === "event") {
    if (!content.eventId) return { ok: false, error: "This email was not about one event." };
    const eventScope: UnsubscribeScope = { ...content, eventId: content.eventId };
    if (subscribed) await resubscribeToEmail(eventScope);
    else await optOutOfEmail(eventScope);
  } else if (subscribed) {
    await resubscribeToOrganisation(content);
  } else {
    await optOutOfOrganisation(content);
  }
  const view = await viewForScope(content);
  return view ? { ok: true, view } : { ok: false, error: INVALID_LINK };
}

/*
 * Account → Email preferences: the signed-in person's verified address, with
 * the organisations and events they registered for (by `RSVP.userId`, never
 * an email match) and any opt-out already recorded for the address. An
 * unverified address may belong to someone else, so it shows and changes
 * nothing.
 */

/**
 * `coveredByOrganisation`: an organisation-wide `event_messages` opt-out
 * already stops this event's emails, whatever the organisation's other
 * categories (delivery checks the category alone).
 */
export type AccountEventPreference = { id: string; title: string; startDateTime: Date; timezone: string; optedOut: boolean; coveredByOrganisation: boolean };

export type AccountOrganisationPreference = {
  id: string;
  name: string;
  logoUrl: string | null;
  state: OrganisationOptOutState;
  events: AccountEventPreference[];
};

export type AccountEmailPreferences =
  | { state: "unverified" }
  | { state: "unavailable" }
  | { state: "ready"; email: string; organisations: AccountOrganisationPreference[]; truncated: boolean };

/** Registrations and opt-outs read for the page; enough for anyone, and bounded for everyone. */
const ACCOUNT_REGISTRATION_LIMIT = 500;
const ACCOUNT_PREFERENCE_LIMIT = 1000;

async function verifiedAccountKey(userId: string): Promise<{ state: "unverified" } | { state: "unavailable" } | { state: "ready"; email: string; key: string }> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true, emailVerified: true } });
  const email = user?.emailVerified && user.email ? normaliseEmailAddress(user.email) : null;
  if (!email) return { state: "unverified" };
  if (!emailKeysConfigured()) return { state: "unavailable" };
  return { state: "ready", email, key: emailKey(email) };
}

export async function loadAccountEmailPreferences(userId: string): Promise<AccountEmailPreferences> {
  const account = await verifiedAccountKey(userId);
  if (account.state !== "ready") return account;
  const [registrations, rows] = await Promise.all([
    prisma.rSVP.findMany({
      where: { userId, eventId: { not: null } },
      orderBy: { createdAt: "desc" },
      take: ACCOUNT_REGISTRATION_LIMIT + 1,
      select: { eventId: true },
    }),
    prisma.emailPreference.findMany({
      where: { emailKey: account.key },
      orderBy: { optedOutAt: "desc" },
      take: ACCOUNT_PREFERENCE_LIMIT + 1,
      select: { organisationId: true, eventId: true, category: true },
    }),
  ]);
  const truncated = registrations.length > ACCOUNT_REGISTRATION_LIMIT || rows.length > ACCOUNT_PREFERENCE_LIMIT;
  const eventIds = new Set<string>();
  for (const registration of registrations.slice(0, ACCOUNT_REGISTRATION_LIMIT)) if (registration.eventId) eventIds.add(registration.eventId);
  const kept = rows.slice(0, ACCOUNT_PREFERENCE_LIMIT);
  for (const row of kept) if (row.eventId) eventIds.add(row.eventId);
  const events = eventIds.size
    ? await prisma.event.findMany({
        where: { id: { in: [...eventIds] } },
        select: { id: true, title: true, startDateTime: true, timezone: true, organisation: { select: { id: true, name: true, logoUrl: true } } },
      })
    : [];
  const organisationIds = new Set([...events.map((event) => event.organisation.id), ...kept.map((row) => row.organisationId)]);
  const missing = [...organisationIds].filter((id) => !events.some((event) => event.organisation.id === id));
  const extraOrganisations = missing.length
    ? await prisma.organisation.findMany({ where: { id: { in: missing } }, select: { id: true, name: true, logoUrl: true } })
    : [];

  const organisations = new Map<string, AccountOrganisationPreference>();
  for (const organisation of [...events.map((event) => event.organisation), ...extraOrganisations]) {
    if (organisations.has(organisation.id)) continue;
    const categories = new Set(kept.filter((row) => row.organisationId === organisation.id && row.eventId === null).map((row) => row.category));
    organisations.set(organisation.id, { id: organisation.id, name: organisation.name, logoUrl: organisation.logoUrl, state: organisationState(categories), events: [] });
  }
  const eventOptOuts = new Set(kept.filter((row) => row.eventId && row.category === "event_messages").map((row) => row.eventId));
  const eventMessagesStopped = new Set(kept.filter((row) => row.eventId === null && row.category === "event_messages").map((row) => row.organisationId));
  for (const event of events) {
    organisations.get(event.organisation.id)?.events.push({
      id: event.id,
      title: event.title,
      startDateTime: event.startDateTime,
      timezone: event.timezone,
      optedOut: eventOptOuts.has(event.id),
      coveredByOrganisation: eventMessagesStopped.has(event.organisation.id),
    });
  }
  const list = [...organisations.values()];
  for (const organisation of list) organisation.events.sort((a, b) => b.startDateTime.getTime() - a.startDateTime.getTime() || a.title.localeCompare(b.title));
  list.sort((a, b) => a.name.localeCompare(b.name));
  return { state: "ready", email: account.email, organisations: list, truncated };
}

const ID = z.string().trim().min(1).max(64);

export const accountPreferenceChangeSchema = z
  .object({
    organisationId: ID,
    eventId: ID.nullable().optional(),
    subscribed: z.boolean(),
  })
  .strict();

/**
 * A change from Account → Email preferences, for the signed-in person's own
 * verified address only. Stopping needs a link to the organisation (a
 * registration of theirs at the event, or anywhere in the organisation for
 * all its emails) or an opt-out already recorded there; starting again only
 * ever removes the address's own rows. Unknown, foreign and unrelated ids all
 * get the same answer.
 */
export async function changeAccountEmailPreferenceForUser(userId: string | null, input: unknown): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!userId) return { ok: false, error: "You must be signed in." };
  const parsed = accountPreferenceChangeSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request." };
  const account = await verifiedAccountKey(userId);
  if (account.state === "unverified") return { ok: false, error: "Verify your email address to manage the emails sent to it." };
  if (account.state === "unavailable") return { ok: false, error: "Email preferences are not available on this site." };
  const { organisationId, subscribed } = parsed.data;
  const eventId = parsed.data.eventId ?? null;
  const notFound = { ok: false as const, error: "We could not find that organisation or event in your registrations." };

  if (!subscribed) {
    const [registration, recorded] = await Promise.all([
      prisma.rSVP.findFirst({ where: { userId, event: eventId ? { id: eventId, organisationId } : { organisationId } }, select: { id: true } }),
      prisma.emailPreference.findFirst({ where: { emailKey: account.key, organisationId, ...(eventId ? { eventId } : {}) }, select: { id: true } }),
    ]);
    if (!registration && !recorded) return notFound;
    if (eventId) await optOutOfEmail({ emailKey: account.key, organisationId, eventId, category: "event_messages" });
    else await optOutOfOrganisation({ emailKey: account.key, organisationId });
    return { ok: true };
  }
  if (eventId) await resubscribeToEmail({ emailKey: account.key, organisationId, eventId, category: "event_messages" });
  else await resubscribeToOrganisation({ emailKey: account.key, organisationId });
  return { ok: true };
}
