import "server-only";

import type { AccountExportSource } from "@/lib/accountDataExport";
import { loadProfile } from "@/lib/personalData/exportLoaders";
import { personalDataRegistry } from "@/lib/personalData/registry";
import type { RetentionStage, RetentionTargetKind } from "@/lib/retention/policy";
import type {
  AccountSubject,
  AnonymiseTarget,
  ExportContext,
  GroupRetentionCounter,
  ModelName,
  PersonalDataClient,
  PolicyRetentionHandler,
  PersonalEntry,
  RegistryEntry,
  RetentionScope,
} from "@/lib/personalData/types";

/**
 * Runners over the personal data registry (docs/PERSONAL_DATA.md). They walk
 * every personal entry in registry order and call its handler, so a model
 * added to the registry is covered without changing the callers.
 *
 * Callers own the transaction and the locks: these functions never open a
 * transaction, never audit, and never decide whose data may be touched.
 */

// Read lazily: the policy retention handlers (lib/personalData/policyRetention.ts)
// call the runners below and are themselves listed in the registry, so this
// module may load before the registry has finished evaluating.
let cachedPersonal: Array<[ModelName, PersonalEntry]> | null = null;

/** Every personal model with its entry, in registry (schema) order. */
export function personalEntries(): Array<[ModelName, PersonalEntry]> {
  cachedPersonal ??= (Object.entries(personalDataRegistry) as Array<[ModelName, RegistryEntry]>)
    .filter((pair): pair is [ModelName, PersonalEntry] => pair[1].personal);
  return cachedPersonal;
}

/* ---------- Personal export ---------- */

/**
 * Load the personal export source for one user: the profile first (no row
 * means no account), then every other section's loader in parallel.
 */
export async function loadPersonalExport(client: PersonalDataClient, userId: string): Promise<AccountExportSource | null> {
  const user = await loadProfile(client, userId);
  if (!user) return null;
  const context: ExportContext = { userId, user };
  const loaders = personalEntries().flatMap(([, entry]) => {
    const rule = entry.exportForUser;
    return "section" in rule && rule.section !== "user" ? [{ section: rule.section, load: rule.load }] : [];
  });
  const loaded = await Promise.all(loaders.map(async ({ section, load }) => [section, await load(client, context)] as const));
  return { user, ...Object.fromEntries(loaded) } as AccountExportSource;
}

/* ---------- Retention ---------- */

const emptyCounters = (): Record<GroupRetentionCounter, number> => ({ guardianDetails: 0, consents: 0, answers: 0 });

function retentionHandlers(scope: RetentionScope) {
  return personalEntries().flatMap(([, entry]) => {
    const rule = entry.retention;
    if (rule.action !== "remove") return [];
    const handler = scope.kind === "eventGroup" ? rule.eventGroup : undefined;
    return handler ? [handler] : [];
  });
}

/** How many rows still hold what the scope's removal would remove, by counter. */
export async function countRetention(client: PersonalDataClient, scope: RetentionScope) {
  const counters = emptyCounters();
  const counts = await Promise.all(retentionHandlers(scope).map(async (handler) => [handler.counter, await handler.count(client, scope)] as const));
  for (const [counter, count] of counts) counters[counter] += count;
  return counters;
}

/** Run the scope's removal; returns the rows changed, by counter. Run inside the caller's transaction. */
export async function runRetention(client: PersonalDataClient, scope: RetentionScope) {
  const counters = emptyCounters();
  // One statement at a time: a transaction client runs queries sequentially anyway.
  for (const handler of retentionHandlers(scope)) counters[handler.counter] += await handler.run(client, scope);
  return counters;
}

/* ---------- Organisation retention policies ---------- */

/** The `policy` handlers for one kind of target and stage, in registry order. */
export function policyRetentionHandlers(target: RetentionTargetKind, stage: RetentionStage): Array<{ model: ModelName; handler: PolicyRetentionHandler }> {
  return personalEntries().flatMap(([model, entry]) => {
    const rule = entry.retention;
    if (rule.action !== "remove" || !rule.policy) return [];
    return rule.policy.filter((handler) => handler.target === target && handler.stage === stage).map((handler) => ({ model, handler }));
  });
}

/**
 * One batch of a retention policy step (docs/RETENTION.md): every matching
 * `policy` handler in registry order, sharing `limit` rows. `done` is true
 * once every handler found less than it was allowed, so nothing is left.
 * Run inside the caller's transaction, under the target's row lock.
 */
export async function runPolicyRetention(
  client: PersonalDataClient,
  step: { target: RetentionTargetKind; targetId: string; stage: RetentionStage },
  limit: number,
  now: Date,
): Promise<{ changed: number; done: boolean }> {
  let changed = 0;
  for (const { handler } of policyRetentionHandlers(step.target, step.stage)) {
    const remaining = limit - changed;
    if (remaining <= 0) return { changed, done: false };
    const count = await handler.run(client, step.targetId, remaining, now);
    changed += count;
    if (count >= remaining) return { changed, done: false };
  }
  return { changed, done: true };
}

/* ---------- Anonymising ---------- */

export type AnonymiseCounts = Partial<Record<ModelName, number>>;

async function runAnonymise(client: PersonalDataClient, target: AnonymiseTarget, ids: readonly string[], now: Date, counts: AnonymiseCounts) {
  if (ids.length === 0) return counts;
  const handlers = personalEntries().flatMap(([model, entry]) => {
    const rule = entry.anonymise;
    return "target" in rule && rule.target === target ? [{ model, rule }] : [];
  });
  // Handlers that find their rows by the person's address (`matchedBy`) first, before it is replaced.
  for (const { model, rule } of [...handlers.filter(({ rule }) => rule.matchedBy), ...handlers.filter(({ rule }) => !rule.matchedBy)]) {
    counts[model] = (counts[model] ?? 0) + (await rule.run(client, ids, now));
  }
  return counts;
}

/**
 * Anonymise registrations: keep each row for counts and drop the person
 * through every `registration` handler. Children a parent registered in the
 * same form are included, since their registrations hold the parent's name
 * and email. Returns rows touched per model. The caller locks the events.
 */
export async function anonymiseRegistrations(client: PersonalDataClient, rsvpIds: readonly string[], now: Date = new Date()): Promise<AnonymiseCounts> {
  const ids = [...new Set(rsvpIds)];
  if (ids.length === 0) return {};
  const children = await client.rSVP.findMany({ where: { guardianRsvpId: { in: ids } }, select: { id: true } });
  const all = [...new Set([...ids, ...children.map((child) => child.id)])];
  return runAnonymise(client, "registration", all, now, {});
}

/**
 * Anonymise event-group bookings through every `booking` handler, then the
 * registrations of their passes. Returns rows touched per model. The caller
 * locks the group.
 */
export async function anonymiseBookings(client: PersonalDataClient, bookingIds: readonly string[], now: Date = new Date()): Promise<AnonymiseCounts> {
  const ids = [...new Set(bookingIds)];
  if (ids.length === 0) return {};
  const counts = await runAnonymise(client, "booking", ids, now, {});
  const rsvps = await client.rSVP.findMany({ where: { pass: { bookingId: { in: ids } } }, select: { id: true } });
  return runAnonymise(client, "registration", rsvps.map((rsvp) => rsvp.id), now, counts);
}

/* ---------- Account deletion ---------- */

/**
 * Delete the rows account deletion must remove explicitly because no
 * foreign key reaches them (keyed by email or by the user id inside a text
 * column). Run it in the same transaction that deletes the `User` row, which
 * then cascades or clears the rest as the registry records. Registrations
 * and bookings are not touched here: cancel or anonymise them first.
 */
export async function deleteForUser(client: PersonalDataClient, subject: AccountSubject): Promise<Partial<Record<ModelName, number>>> {
  const counts: Partial<Record<ModelName, number>> = {};
  for (const [model, entry] of personalEntries()) {
    const rule = entry.deleteForUser;
    if (rule.action !== "delete") continue;
    counts[model] = await rule.run(client, subject);
  }
  return counts;
}
