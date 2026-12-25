import { randomUUID } from "node:crypto";
import { EventPermission, EventPrivacyType, EventStatus, IntegrationConnectionStatus, IntegrationSyncStatus, MembershipRole, RegistrationFieldType } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Integrations framework (docs/INTEGRATIONS.md, roadmap 7.2) against a real
 * PostgreSQL database, with the in-memory fake provider standing in for
 * Google Sheets: who may connect and sync (wrong role, other tenants),
 * encrypted credentials, dirty marking from the real registration and
 * check-in mutations, the worker's leases, turn-taking, quotas, retries and
 * stops, Resync, column changes, token refresh, anonymising and disconnect.
 */

// `signedInAt`: when the session last completed sign-in (lib/reauth.ts); recent unless a test says otherwise.
const identity = vi.hoisted(() => ({ id: "", signedInAt: null as number | null }));
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id }, authenticatedAt: identity.signedInAt ?? Date.now() } : null) }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

process.env.MFA_ENCRYPTION_KEY ||= Buffer.alloc(32, 7).toString("base64");

import { prisma } from "@/lib/db";
import {
  createIntegrationSyncAction,
  disconnectIntegrationAction,
  loadIntegrationColumnOptionsAction,
  removeIntegrationSyncAction,
  requestIntegrationResyncAction,
  updateIntegrationSyncColumnsAction,
} from "@/app/actions/integrations";
import { saveIntegrationConnection } from "@/lib/integrations/connections";
import { decryptIntegrationCredentials, encryptIntegrationCredentials, IntegrationCredentialsUnreadableError } from "@/lib/integrations/credentials";
import { setIntegrationAdapterForTests } from "@/lib/integrations/adapters";
import { INTEGRATION_MAX_CONSECUTIVE_FAILURES, runIntegrationSyncBatch } from "@/lib/integrations/worker";
import { flushIntegrationMarks, markIntegrationRowsDirty } from "@/lib/integrations/dirty";
import { takeIntegrationQuota } from "@/lib/integrations/quota";
import { loadIntegrationSettings } from "@/lib/integrations/queries";
import { answerColumnKey } from "@/lib/integrations/columns";
import { submitRsvpCore } from "@/lib/rsvpCore";
import { cancelRsvpForUser } from "@/lib/core/rsvpCancel";
import { updateRsvpRegistrationForUser } from "@/lib/core/rsvpAdmin";
import { updateAccountProfileForUser } from "@/lib/core/accountProfile";
import { commitCheckInProjection } from "@/lib/checkInMutations";
import { anonymiseRegistrations } from "@/lib/personalData/run";
import { flushWebhookEmits } from "@/lib/webhooks/emit";
import { loadFeatureAdoption } from "@/lib/featureAdoption";
import { createFakeIntegrationAdapter, type FakeIntegrationAdapter } from "../helpers/fakeIntegrationAdapter";

const suffix = randomUUID().replace(/-/g, "").slice(0, 16);
const orgSlug = `integr-a-${suffix}`;
const otherOrgSlug = `integr-b-${suffix}`;
let orgId = "";
let otherOrgId = "";
let ownerId = "";
let adminId = "";
let memberId = "";
let collaboratorId = "";
let otherAdminId = "";
let eventId = "";
let eventSlug = "";
let otherEventId = "";
let dietaryFieldId = "";
let workshopsFieldId = "";
let fake: FakeIntegrationAdapter;

const ACCESS_TOKEN = `ya29.fake-access-${suffix}`;
const REFRESH_TOKEN = `1//fake-refresh-${suffix}`;

function as(userId: string, options: { stale?: boolean } = {}) {
  identity.id = userId;
  identity.signedInAt = options.stale ? Date.now() - 60 * 60_000 : null;
}

async function settle() {
  await flushWebhookEmits();
  await flushIntegrationMarks();
}

/** Every due sync now, as the minute timer would, with a fresh quota minute. */
async function syncNow(options: { limit?: number } = {}) {
  await prisma.integrationSync.updateMany({ data: { nextAttemptAt: new Date(Date.now() - 1000) } });
  await prisma.integrationQuotaWindow.deleteMany({});
  return runIntegrationSyncBatch({ limit: options.limit ?? 50 });
}

async function connect(organisationId = orgId, userId = adminId, accessToken = ACCESS_TOKEN) {
  const saved = await saveIntegrationConnection({
    organisationId,
    provider: "GOOGLE_SHEETS",
    accountLabel: "ada@example.test",
    credentials: { accessToken, refreshToken: REFRESH_TOKEN },
    scopes: ["https://www.googleapis.com/auth/drive.file"],
    connectedByUserId: userId,
  });
  if (!saved.ok) throw new Error(`connect failed: ${saved.error}`);
  return saved.connectionId;
}

async function register(name: string, dietary = "", workshops: string[] = []) {
  const email = `${name.toLowerCase().replace(/\s+/g, "-")}-${suffix}@example.test`;
  const answers = { ...(dietary ? { dietary } : {}), ...(workshops.length > 0 ? { workshops } : {}) };
  const result = await submitRsvpCore({ orgSlug, eventSlug, guestEmail: email, name, answers }, { userId: null });
  expect(result.ok, JSON.stringify(result)).toBe(true);
  await settle();
  return prisma.rSVP.findFirstOrThrow({ where: { eventId, guestEmail: email } });
}

async function addSync(connectionId: string, columns: string[], forEventId = eventId) {
  const result = await createIntegrationSyncAction({ organisationSlug: orgSlug, connectionId, eventId: forEventId, columns, acknowledgeOutsideRetention: true });
  if (!result.ok || !result.data) throw new Error(`sync failed: ${JSON.stringify(result)}`);
  return result.data.syncId;
}

async function targetOf(syncId: string) {
  const sync = await prisma.integrationSync.findUniqueOrThrow({ where: { id: syncId } });
  return sync.targetId!;
}

async function resetIntegrations() {
  await prisma.integrationConnection.deleteMany({ where: { organisationId: { in: [orgId, otherOrgId] } } });
  await prisma.integrationQuotaWindow.deleteMany({});
  await prisma.rSVP.deleteMany({ where: { eventId: { in: [eventId, otherEventId] } } });
}

describe.sequential("integrations framework", () => {
  beforeAll(async () => {
    const [org, otherOrg] = await Promise.all([
      prisma.organisation.create({ data: { name: "Integrations A", slug: orgSlug } }),
      prisma.organisation.create({ data: { name: "Integrations B", slug: otherOrgSlug } }),
    ]);
    orgId = org.id;
    otherOrgId = otherOrg.id;
    const users = await Promise.all(
      ["owner", "admin", "member", "collab", "other-admin"].map((label) =>
        prisma.user.create({ data: { name: `Integrations ${label}`, email: `integr-${label}-${suffix}@example.test`, emailVerified: new Date() } }),
      ),
    );
    [ownerId, adminId, memberId, collaboratorId, otherAdminId] = users.map((user) => user.id) as [string, string, string, string, string];
    await prisma.membership.createMany({
      data: [
        { userId: ownerId, organisationId: orgId, role: MembershipRole.OWNER },
        { userId: adminId, organisationId: orgId, role: MembershipRole.ADMIN },
        { userId: memberId, organisationId: orgId, role: MembershipRole.MEMBER },
        { userId: otherAdminId, organisationId: otherOrgId, role: MembershipRole.ADMIN },
      ],
    });
    eventSlug = `integr-event-${suffix}`;
    const base = { startDateTime: new Date("2031-03-01T10:00:00Z"), endDateTime: new Date("2031-03-01T12:00:00Z"), timezone: "Europe/London", status: EventStatus.PUBLISHED, privacyType: EventPrivacyType.PUBLIC };
    const event = await prisma.event.create({
      data: {
        ...base,
        organisationId: orgId,
        title: "Integrations meetup",
        slug: eventSlug,
        page: { create: { isPublished: true } },
        registrationForm: {
          create: {
            fields: {
              create: [
                { key: "dietary", label: "Dietary needs", type: RegistrationFieldType.TEXT, sortOrder: 1 },
                { key: "workshops", label: "Workshops", type: RegistrationFieldType.MULTI_SELECT, sortOrder: 2, options: ["Soldering", "Woodwork", "Robotics"] },
              ],
            },
          },
        },
      },
      include: { registrationForm: { include: { fields: true } } },
    });
    eventId = event.id;
    dietaryFieldId = event.registrationForm!.fields.find((field) => field.key === "dietary")!.id;
    workshopsFieldId = event.registrationForm!.fields.find((field) => field.key === "workshops")!.id;
    const otherEvent = await prisma.event.create({ data: { ...base, organisationId: otherOrgId, title: "Other tenant event", slug: `integr-other-${suffix}`, page: { create: { isPublished: true } } } });
    otherEventId = otherEvent.id;
    // Every grant on the event is still not an organisation permission.
    await prisma.eventCollaborator.create({ data: { eventId, userId: collaboratorId, permissions: Object.values(EventPermission) } });
  });

  beforeEach(async () => {
    fake = createFakeIntegrationAdapter();
    setIntegrationAdapterForTests("GOOGLE_SHEETS", fake.adapter);
    await resetIntegrations();
    as(adminId);
  });

  afterAll(async () => {
    setIntegrationAdapterForTests("GOOGLE_SHEETS", null);
    await settle();
    await prisma.organisation.deleteMany({ where: { id: { in: [orgId, otherOrgId].filter(Boolean) } } });
    await prisma.user.deleteMany({ where: { email: { endsWith: `-${suffix}@example.test` } } });
    await prisma.$disconnect();
  });

  it("stores credentials encrypted, bound to the organisation, and audits without them", async () => {
    const connectionId = await connect();
    const stored = await prisma.integrationConnection.findUniqueOrThrow({ where: { id: connectionId } });
    expect(stored.credentialsEncrypted).not.toContain(ACCESS_TOKEN);
    expect(stored.credentialsEncrypted).not.toContain(REFRESH_TOKEN);
    expect(decryptIntegrationCredentials(orgId, stored.credentialsEncrypted)).toEqual({ accessToken: ACCESS_TOKEN, refreshToken: REFRESH_TOKEN });
    // Copied to another organisation's row, the ciphertext does not decrypt.
    expect(() => decryptIntegrationCredentials(otherOrgId, stored.credentialsEncrypted)).toThrow(IntegrationCredentialsUnreadableError);
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { action: "INTEGRATION_CONNECTED", targetId: connectionId } });
    expect(audit.actorUserId).toBe(adminId);
    expect(JSON.stringify(audit.metadata)).not.toMatch(new RegExp(`${suffix}|ya29|example\\.test`));
    // The read model never carries credentials, not even encrypted.
    const settings = JSON.stringify(await loadIntegrationSettings(orgId));
    expect(settings).not.toContain(stored.credentialsEncrypted);
    expect(settings).not.toMatch(/credentials|ya29|1\/\//);

    // Reconnecting replaces the credentials of the same row.
    const again = await saveIntegrationConnection({
      organisationId: orgId,
      provider: "GOOGLE_SHEETS",
      accountLabel: "ada@example.test",
      credentials: { accessToken: "ya29.replaced" },
      scopes: [],
      connectedByUserId: ownerId,
      replaceConnectionId: connectionId,
    });
    expect(again).toEqual({ ok: true, connectionId, reconnected: true });
    // Another organisation cannot reconnect (overwrite) this one.
    await expect(
      saveIntegrationConnection({ organisationId: otherOrgId, provider: "GOOGLE_SHEETS", accountLabel: "", credentials: { accessToken: "x" }, scopes: [], connectedByUserId: otherAdminId, replaceConnectionId: connectionId }),
    ).resolves.toEqual({ ok: false, error: "not-found" });
  });

  it("caps connections per organisation under concurrent saves", async () => {
    const results = await Promise.all(Array.from({ length: 12 }, (_, index) => saveIntegrationConnection({ organisationId: orgId, provider: "NOTION", accountLabel: `Workspace ${index}`, credentials: { accessToken: `secret_${index}` }, scopes: [], connectedByUserId: adminId })));
    expect(results.filter((result) => result.ok)).toHaveLength(10);
    expect(results.filter((result) => !result.ok)).toEqual([{ ok: false, error: "limit" }, { ok: false, error: "limit" }]);
  });

  it("refuses members, co-organisers and other organisations' admins", async () => {
    const connectionId = await connect();
    const syncId = await addSync(connectionId, ["name"]);
    const refusal = { ok: false, error: "Only organisation owners and admins can manage integrations." };
    for (const userId of [memberId, collaboratorId]) {
      as(userId);
      await expect(createIntegrationSyncAction({ organisationSlug: orgSlug, connectionId, eventId, columns: ["name"], acknowledgeOutsideRetention: true })).resolves.toEqual(refusal);
      await expect(loadIntegrationColumnOptionsAction({ organisationSlug: orgSlug, eventId })).resolves.toEqual(refusal);
      await expect(requestIntegrationResyncAction({ organisationSlug: orgSlug, syncId })).resolves.toEqual(refusal);
      await expect(updateIntegrationSyncColumnsAction({ organisationSlug: orgSlug, syncId, columns: ["name", "email"] })).resolves.toEqual(refusal);
      await expect(removeIntegrationSyncAction({ organisationSlug: orgSlug, syncId })).resolves.toEqual(refusal);
      await expect(disconnectIntegrationAction({ organisationSlug: orgSlug, connectionId })).resolves.toEqual(refusal);
    }
    // Signed out.
    identity.id = "";
    await expect(requestIntegrationResyncAction({ organisationSlug: orgSlug, syncId })).resolves.toEqual({ ok: false, error: "You must be signed in." });

    // Another tenant's admin through their own organisation: not found, and nothing changes.
    as(otherAdminId);
    await expect(requestIntegrationResyncAction({ organisationSlug: otherOrgSlug, syncId })).resolves.toEqual({ ok: false, error: "Sync not found." });
    await expect(updateIntegrationSyncColumnsAction({ organisationSlug: otherOrgSlug, syncId, columns: ["email"] })).resolves.toEqual({ ok: false, error: "Sync not found." });
    await expect(removeIntegrationSyncAction({ organisationSlug: otherOrgSlug, syncId })).resolves.toEqual({ ok: false, error: "Sync not found." });
    await expect(disconnectIntegrationAction({ organisationSlug: otherOrgSlug, connectionId })).resolves.toEqual({ ok: false, error: "Integration not found." });
    await expect(createIntegrationSyncAction({ organisationSlug: otherOrgSlug, connectionId, eventId: otherEventId, columns: ["name"], acknowledgeOutsideRetention: true })).resolves.toEqual({ ok: false, error: "Integration not found." });
    await expect(loadIntegrationColumnOptionsAction({ organisationSlug: otherOrgSlug, eventId })).resolves.toEqual({ ok: false, error: "Event not found." });
    // ...and through this organisation's slug they are not a member there.
    await expect(disconnectIntegrationAction({ organisationSlug: orgSlug, connectionId })).resolves.toEqual(refusal);
    await expect((await loadIntegrationSettings(otherOrgId)).connections).toEqual([]);

    // This organisation's admin cannot sync another organisation's event either.
    as(adminId);
    await expect(createIntegrationSyncAction({ organisationSlug: orgSlug, connectionId, eventId: otherEventId, columns: ["name"], acknowledgeOutsideRetention: true })).resolves.toEqual({ ok: false, error: "Event not found." });
    expect(fake.revoked).toEqual([]);
    await expect(prisma.integrationSync.count({ where: { id: syncId } })).resolves.toBe(1);
    await expect(prisma.integrationConnection.count({ where: { id: connectionId } })).resolves.toBe(1);
  });

  it("needs the acknowledgement, a recent sign-in and columns the event offers; caps syncs per event", async () => {
    const connectionId = await connect();
    await expect(createIntegrationSyncAction({ organisationSlug: orgSlug, connectionId, eventId, columns: ["name"] })).resolves.toEqual({ ok: false, error: "Confirm that you understand where the copied data goes." });
    await expect(createIntegrationSyncAction({ organisationSlug: orgSlug, connectionId, eventId, columns: ["name"], acknowledgeOutsideRetention: false })).resolves.toMatchObject({ ok: false });
    await expect(createIntegrationSyncAction({ organisationSlug: orgSlug, connectionId, eventId, columns: [], acknowledgeOutsideRetention: true })).resolves.toEqual({ ok: false, error: "Choose an event and at least one column." });
    // A bearer link is not a column, whatever is asked.
    await expect(createIntegrationSyncAction({ organisationSlug: orgSlug, connectionId, eventId, columns: ["name", "ticketUrl"], acknowledgeOutsideRetention: true })).resolves.toMatchObject({ ok: false });
    await expect(createIntegrationSyncAction({ organisationSlug: orgSlug, connectionId, eventId, columns: ["name", "team"], acknowledgeOutsideRetention: true })).resolves.toEqual({ ok: false, error: "A chosen column is no longer available. Refresh and try again." });
    await expect(createIntegrationSyncAction({ organisationSlug: orgSlug, connectionId, eventId, columns: [answerColumnKey("not-a-field")], acknowledgeOutsideRetention: true })).resolves.toMatchObject({ ok: false });

    as(adminId, { stale: true });
    await expect(createIntegrationSyncAction({ organisationSlug: orgSlug, connectionId, eventId, columns: ["name"], acknowledgeOutsideRetention: true })).resolves.toMatchObject({ ok: false, reauthRequired: true });
    as(adminId);

    const options = await loadIntegrationColumnOptionsAction({ organisationSlug: orgSlug, eventId });
    expect(options).toMatchObject({ ok: true });
    const keys = options.ok ? options.data!.options.map((option) => option.key) : [];
    expect(keys).toEqual(["name", "email", "status", "registeredAt", "checkedInAt", answerColumnKey(dietaryFieldId), answerColumnKey(workshopsFieldId)]);

    const syncId = await addSync(connectionId, [answerColumnKey(dietaryFieldId), "email", "name"]);
    const sync = await prisma.integrationSync.findUniqueOrThrow({ where: { id: syncId } });
    // Stored in the event's display order, whatever order they were ticked in.
    expect(sync.columns).toEqual(["name", "email", answerColumnKey(dietaryFieldId)]);
    expect(sync.resyncRequestedAt).not.toBeNull();
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { action: "INTEGRATION_SYNC_CREATED", targetId: syncId } });
    expect(audit.metadata).toEqual({ provider: "GOOGLE_SHEETS", eventId, columnCount: 3, columns: "Name, Email, Dietary needs" });

    await addSync(connectionId, ["name"]);
    await addSync(connectionId, ["name"]);
    await expect(createIntegrationSyncAction({ organisationSlug: orgSlug, connectionId, eventId, columns: ["name"], acknowledgeOutsideRetention: true })).resolves.toEqual({ ok: false, error: "An event can have up to 3 syncs." });
  });

  it("copies an event's registrations on the first pass, never a ticket link", async () => {
    const ada = await register("Ada Lovelace", "Vegetarian");
    await register("Grace Hopper");
    const connectionId = await connect();
    const syncId = await addSync(connectionId, ["name", "email", "status", answerColumnKey(dietaryFieldId)]);
    expect(await syncNow()).toMatchObject({ synced: 1, failed: 0, written: 2 });

    const targetId = await targetOf(syncId);
    expect(fake.targets.get(targetId)!.header.map((column) => column.header)).toEqual(["Name", "Email", "Status", "Dietary needs"]);
    expect(fake.targets.get(targetId)!.title).toBe("Integrations meetup registrations");
    expect(fake.rowsOf(targetId)).toEqual([
      { name: "Ada Lovelace", email: `ada-lovelace-${suffix}@example.test`, status: "Confirmed", [answerColumnKey(dietaryFieldId)]: "Vegetarian" },
      { name: "Grace Hopper", email: `grace-hopper-${suffix}@example.test`, status: "Confirmed", [answerColumnKey(dietaryFieldId)]: "" },
    ]);
    expect(JSON.stringify([...fake.targets.values()].map((target) => [...target.rows.values()]))).not.toContain(ada.checkInToken);
    // The adapter got the decrypted access token for the call, and only that call.
    expect(fake.calls.every((call) => call.accessToken === ACCESS_TOKEN)).toBe(true);
    const sync = await prisma.integrationSync.findUniqueOrThrow({ where: { id: syncId } });
    expect(sync).toMatchObject({ resyncRequestedAt: null, lastError: null, lockedAt: null, targetUrl: `https://sheets.example.test/${targetId}` });
    expect(sync.lastSyncedAt).not.toBeNull();
    // Nothing left to do: the next pass claims nothing.
    expect(await syncNow()).toEqual({ synced: 0, failed: 0, written: 0, deleted: 0 });
  });

  it("copies every choice of a multiple-choice answer", async () => {
    await register("Katherine Johnson", "", ["Soldering", "Robotics"]);
    await register("Mary Jackson", "", ["Woodwork"]);
    const connectionId = await connect();
    const syncId = await addSync(connectionId, ["name", answerColumnKey(workshopsFieldId)]);
    await syncNow();
    expect(fake.rowsOf(await targetOf(syncId))).toEqual([
      { name: "Katherine Johnson", [answerColumnKey(workshopsFieldId)]: "Soldering, Robotics" },
      { name: "Mary Jackson", [answerColumnKey(workshopsFieldId)]: "Woodwork" },
    ]);
  });

  it("cuts a provider call off at the pass's budget without counting a failure", async () => {
    fake = createFakeIntegrationAdapter({
      upsertGate: (signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
    });
    setIntegrationAdapterForTests("GOOGLE_SHEETS", fake.adapter);
    await register("Dorothy Vaughan");
    const connectionId = await connect();
    const syncId = await addSync(connectionId, ["name"]);
    await prisma.integrationSync.updateMany({ data: { nextAttemptAt: new Date(Date.now() - 1000) } });
    await prisma.integrationQuotaWindow.deleteMany({});
    const started = Date.now();
    const result = await runIntegrationSyncBatch({ limit: 50, budgetMs: 6_000 });
    // Cut off at the budget, not after the 20-second call timeout.
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(result).toMatchObject({ failed: 0, written: 0 });
    const sync = await prisma.integrationSync.findUniqueOrThrow({ where: { id: syncId } });
    expect(sync).toMatchObject({ consecutiveFailures: 0, lastError: null, lockedAt: null, status: "ACTIVE" });
    expect(await prisma.integrationSyncRow.count({ where: { syncId, dirty: true } })).toBe(1);

    // With less than the minimum left, a pass starts nothing at all.
    const calls = fake.calls.length;
    await prisma.integrationSync.updateMany({ data: { nextAttemptAt: new Date(Date.now() - 1000) } });
    expect(await runIntegrationSyncBatch({ limit: 50, budgetMs: 1_000 })).toMatchObject({ failed: 0, written: 0 });
    expect(fake.calls.length).toBe(calls);
  }, 20_000);

  it("follows registrations, check-ins, edits and cancellations made through the real mutations", async () => {
    const connectionId = await connect();
    const syncId = await addSync(connectionId, ["name", "status", "checkedInAt"]);
    await syncNow();
    const targetId = await targetOf(syncId);
    expect(fake.rowsOf(targetId)).toEqual([]);

    const alan = await register("Alan Turing");
    expect(await prisma.integrationSyncRow.count({ where: { syncId, rsvpId: alan.id, dirty: true } })).toBe(1);
    await syncNow();
    expect(fake.rowsOf(targetId)).toEqual([{ name: "Alan Turing", status: "Confirmed", checkedInAt: "" }]);

    const checkedInAt = new Date("2031-03-01T10:15:00Z");
    await commitCheckInProjection({ rsvpId: alan.id, actorUserId: adminId, source: "online", checkedInAt, force: false });
    await settle();
    await syncNow();
    // The event's own clock (Europe/London, UTC+0 in March).
    expect(fake.rowsOf(targetId)).toEqual([{ name: "Alan Turing", status: "Confirmed", checkedInAt: "2031-03-01T10:15:00+00:00" }]);

    expect(await updateRsvpRegistrationForUser(adminId, { organisationSlug: orgSlug, eventId, rsvpId: alan.id, name: "Alan M. Turing", guestEmail: alan.guestEmail, answers: {} })).toEqual({ ok: true });
    await settle();
    await syncNow();
    expect(fake.rowsOf(targetId)).toEqual([{ name: "Alan M. Turing", status: "Confirmed", checkedInAt: "2031-03-01T10:15:00+00:00" }]);

    // Cancelling deletes the registration: the row's link is cleared and the next pass deletes it outside.
    const grace = await register("Grace Brewster");
    await syncNow();
    expect(fake.rowsOf(targetId)).toHaveLength(2);
    expect(await cancelRsvpForUser(null, { checkInToken: grace.checkInToken })).toMatchObject({ ok: true });
    await settle();
    expect(await prisma.integrationSyncRow.count({ where: { syncId, rsvpId: null } })).toBe(1);
    expect(await syncNow()).toMatchObject({ deleted: 1 });
    expect(fake.rowsOf(targetId)).toEqual([{ name: "Alan M. Turing", status: "Confirmed", checkedInAt: "2031-03-01T10:15:00+00:00" }]);
    expect(await prisma.integrationSyncRow.count({ where: { syncId } })).toBe(1);
  });

  it("resends an account holder's registrations when they rename themselves", async () => {
    const person = await prisma.user.create({ data: { name: "Annie Easley", email: `integr-profile-${suffix}@example.test`, emailVerified: new Date() } });
    const result = await submitRsvpCore({ orgSlug, eventSlug, name: "Annie Easley", answers: {} }, { userId: person.id });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    await settle();
    const connectionId = await connect();
    const syncId = await addSync(connectionId, ["name"]);
    await syncNow();
    expect(fake.rowsOf(await targetOf(syncId))).toEqual([{ name: "Annie Easley" }]);

    // Saving the same name marks nothing; a new name marks the row.
    expect(await updateAccountProfileForUser(person.id, { name: "Annie Easley", profileImageUrl: "" })).toMatchObject({ ok: true });
    await settle();
    expect(await prisma.integrationSyncRow.count({ where: { syncId, dirty: true } })).toBe(0);
    expect(await updateAccountProfileForUser(person.id, { name: "Annie J. Easley", profileImageUrl: "" })).toMatchObject({ ok: true });
    await settle();
    expect(await prisma.integrationSyncRow.count({ where: { syncId, dirty: true } })).toBe(1);
    await syncNow();
    expect(fake.rowsOf(await targetOf(syncId))).toEqual([{ name: "Annie J. Easley" }]);
  });

  it("keeps a row dirty when it changes while it is being written", async () => {
    let release!: () => void;
    let entered!: () => void;
    const enteredUpsert = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    fake = createFakeIntegrationAdapter({ upsertGate: async () => { entered(); await gate; } });
    setIntegrationAdapterForTests("GOOGLE_SHEETS", fake.adapter);
    const rsvp = await register("Edsger Dijkstra");
    const connectionId = await connect();
    const syncId = await addSync(connectionId, ["name"]);

    const first = syncNow();
    await enteredUpsert;
    // A second worker (another replica) finds the sync leased and leaves it alone.
    expect(await runIntegrationSyncBatch({ limit: 50 })).toEqual({ synced: 0, failed: 0, written: 0, deleted: 0 });
    // The registration changes while the first worker is writing it.
    await prisma.rSVP.update({ where: { id: rsvp.id }, data: { guestName: "E. W. Dijkstra" } });
    expect(await markIntegrationRowsDirty(prisma, [rsvp.id])).toBe(1);
    release();
    await first;

    // The first write did not clear the row, so the same pass wrote it again with the new name, to the same row.
    const upserts = fake.calls.filter((call) => call.op === "upsertRows");
    expect(upserts).toHaveLength(2);
    expect(fake.rowsOf(await targetOf(syncId))).toEqual([{ name: "E. W. Dijkstra" }]);
    expect(fake.targets.get(await targetOf(syncId))!.rows.size).toBe(1);
    expect((await prisma.integrationSyncRow.findFirstOrThrow({ where: { syncId, rsvpId: rsvp.id } })).dirty).toBe(false);
  });

  it("takes turns between organisations", async () => {
    // Organisation A has three syncs waiting; B has one. A pass of two reaches B.
    const connectionId = await connect();
    const otherConnectionId = await connect(otherOrgId, otherAdminId);
    const extraEvents = await Promise.all(
      [1, 2, 3].map((n) =>
        prisma.event.create({ data: { organisationId: orgId, title: `Turn ${n}`, slug: `turn-${n}-${suffix}`, startDateTime: new Date("2031-04-01T10:00:00Z"), endDateTime: new Date("2031-04-01T11:00:00Z"), timezone: "UTC", status: EventStatus.PUBLISHED } }),
      ),
    );
    const aSyncs: string[] = [];
    for (const event of extraEvents) aSyncs.push(await addSync(connectionId, ["name"], event.id));
    as(otherAdminId);
    const bSync = await createIntegrationSyncAction({ organisationSlug: otherOrgSlug, connectionId: otherConnectionId, eventId: otherEventId, columns: ["name"], acknowledgeOutsideRetention: true });
    expect(bSync.ok).toBe(true);
    const bSyncId = bSync.ok ? bSync.data!.syncId : "";
    // A was served most recently, so B goes first in the first turn.
    await prisma.deliveryTurn.upsert({ where: { queue_organisationId: { queue: "integration", organisationId: orgId } }, create: { queue: "integration", organisationId: orgId, lastServedAt: new Date() }, update: { lastServedAt: new Date() } });
    await prisma.deliveryTurn.deleteMany({ where: { queue: "integration", organisationId: otherOrgId } });

    expect(await syncNow({ limit: 2 })).toMatchObject({ synced: 2 });
    const done = await prisma.integrationSync.findMany({ where: { lastSyncedAt: { not: null } }, select: { id: true } });
    expect(done.map((sync) => sync.id)).toContain(bSyncId);
    expect(done.filter((sync) => aSyncs.includes(sync.id))).toHaveLength(1);
    await prisma.event.deleteMany({ where: { id: { in: extraEvents.map((event) => event.id) } } });
  });

  it("stays within the per-minute quota across passes", async () => {
    fake = createFakeIntegrationAdapter({ quota: { perConnection: 3, perInstance: 100, rowsPerRequest: 1 } });
    setIntegrationAdapterForTests("GOOGLE_SHEETS", fake.adapter);
    for (const name of ["Ann One", "Ben Two", "Cat Three", "Dan Four"]) await register(name);
    const connectionId = await connect();
    const syncId = await addSync(connectionId, ["name"]);
    // ensureTarget + prepareTarget use 2 of 3 requests; one row fits in the rest of the minute.
    await prisma.integrationQuotaWindow.deleteMany({});
    const first = await runIntegrationSyncBatch();
    expect(first).toMatchObject({ synced: 1, written: 1 });
    const windows = await prisma.integrationQuotaWindow.findMany();
    expect(windows.find((row) => row.key === `connection:${connectionId}`)!.used).toBe(3);
    // Still work to do: the sync stays due and continues in the next minute.
    expect(await prisma.integrationSyncRow.count({ where: { syncId, dirty: true } })).toBe(3);
    expect(await syncNow()).toMatchObject({ written: 3 });
    expect(fake.rowsOf(await targetOf(syncId))).toHaveLength(4);
    expect(fake.calls.filter((call) => call.op === "upsertRows").every((call) => (call.count ?? 0) <= 3)).toBe(true);
  });

  it("keeps each budget per minute and never over its limit", async () => {
    const at = new Date("2031-05-01T10:00:10Z");
    const params = { provider: "NOTION" as const, connectionId: `quota-${suffix}`, perConnection: 5, perInstance: 1000 };
    await prisma.integrationQuotaWindow.deleteMany({});
    expect(await takeIntegrationQuota({ ...params, units: 3, at })).toBe(true);
    expect(await takeIntegrationQuota({ ...params, units: 3, at })).toBe(false);
    expect(await takeIntegrationQuota({ ...params, units: 2, at })).toBe(true);
    expect(await takeIntegrationQuota({ ...params, units: 1, at })).toBe(false);
    // A new minute starts a new window.
    expect(await takeIntegrationQuota({ ...params, units: 5, at: new Date("2031-05-01T10:01:00Z") })).toBe(true);
    // Racing takers never overrun.
    await prisma.integrationQuotaWindow.deleteMany({});
    const results = await Promise.all(Array.from({ length: 20 }, () => takeIntegrationQuota({ ...params, units: 1, at })));
    expect(results.filter(Boolean)).toHaveLength(5);
  });

  it("retries transient failures with a short, safe message and stops after too many", async () => {
    await register("Barbara Liskov");
    const connectionId = await connect();
    const syncId = await addSync(connectionId, ["name"]);
    fake.crashNext("ensureTarget");
    expect(await syncNow()).toMatchObject({ failed: 1 });
    let sync = await prisma.integrationSync.findUniqueOrThrow({ where: { id: syncId } });
    expect(sync).toMatchObject({ status: IntegrationSyncStatus.ACTIVE, consecutiveFailures: 1, lastError: "The sync failed; Yuyu will try again", lockedAt: null });
    expect(sync.nextAttemptAt.getTime()).toBeGreaterThan(Date.now() + 30_000);
    expect(JSON.stringify(sync)).not.toContain("tok_should_not_leak");

    fake.failNext("ensureTarget", "transient", { times: Infinity, message: "Google answered 503" });
    for (let pass = 1; pass < INTEGRATION_MAX_CONSECUTIVE_FAILURES; pass += 1) await syncNow();
    sync = await prisma.integrationSync.findUniqueOrThrow({ where: { id: syncId } });
    expect(sync).toMatchObject({ status: IntegrationSyncStatus.ERROR, consecutiveFailures: INTEGRATION_MAX_CONSECUTIVE_FAILURES, lastError: "Google answered 503" });
    expect(await prisma.auditEvent.count({ where: { action: "INTEGRATION_SYNC_STOPPED", targetId: syncId } })).toBe(1);
    // A stopped sync is not claimed until Resync.
    expect(await syncNow()).toMatchObject({ synced: 0, failed: 0 });

    fake.failNext("ensureTarget", "transient", { times: 0 });
    expect(await requestIntegrationResyncAction({ organisationSlug: orgSlug, syncId })).toEqual({ ok: true });
    sync = await prisma.integrationSync.findUniqueOrThrow({ where: { id: syncId } });
    expect(sync).toMatchObject({ status: IntegrationSyncStatus.ACTIVE, consecutiveFailures: 0, lastError: null });
    expect(await syncNow()).toMatchObject({ synced: 1, written: 1 });
    expect(await prisma.auditEvent.count({ where: { action: "INTEGRATION_SYNC_RESYNC_REQUESTED", targetId: syncId, actorUserId: adminId } })).toBe(1);
  });

  it("saves the rows written before a failure part-way, and handles the failure by its kind", async () => {
    for (const name of ["Radia Perlman", "Shafi Goldwasser", "Leslie Lamport"]) await register(name);
    const connectionId = await connect();
    const syncId = await addSync(connectionId, ["name"]);
    expect(await syncNow()).toMatchObject({ written: 3 });
    const targetId = (await prisma.integrationSync.findUniqueOrThrow({ where: { id: syncId } })).targetId!;
    await prisma.integrationSyncRow.updateMany({ where: { syncId }, data: { dirty: true } });
    await prisma.integrationSync.update({ where: { id: syncId }, data: { consecutiveFailures: 5 } });

    // A transient failure after progress restarts the failure streak instead of adding to it.
    fake.failPartwayNext("transient", 1);
    expect(await syncNow()).toMatchObject({ written: 1, failed: 1 });
    let sync = await prisma.integrationSync.findUniqueOrThrow({ where: { id: syncId } });
    expect(sync).toMatchObject({ status: IntegrationSyncStatus.ACTIVE, consecutiveFailures: 1, lastError: "Fake transient" });
    expect(await prisma.integrationSyncRow.count({ where: { syncId, dirty: true } })).toBe(2);

    // Rate limited part-way: the rows are kept, the connection waits and no failure is counted.
    fake.failPartwayNext("rate_limited", 1);
    expect(await syncNow()).toMatchObject({ written: 1 });
    sync = await prisma.integrationSync.findUniqueOrThrow({ where: { id: syncId } });
    expect(sync).toMatchObject({ status: IntegrationSyncStatus.ACTIVE, consecutiveFailures: 0, lastError: null });
    expect((await prisma.integrationConnection.findUniqueOrThrow({ where: { id: connectionId } })).backoffUntil).not.toBeNull();
    expect(await prisma.integrationSyncRow.count({ where: { syncId, dirty: true } })).toBe(1);
    await prisma.integrationConnection.update({ where: { id: connectionId }, data: { backoffUntil: null } });

    // Refused part-way: the row is kept and the connection asks for a new sign-in.
    await prisma.integrationSyncRow.updateMany({ where: { syncId }, data: { dirty: true } });
    fake.failPartwayNext("auth", 2);
    expect(await syncNow()).toMatchObject({ written: 2 });
    expect((await prisma.integrationConnection.findUniqueOrThrow({ where: { id: connectionId } })).status).toBe("NEEDS_RECONNECT");
    expect(await prisma.integrationSyncRow.count({ where: { syncId, dirty: true } })).toBe(1);
    expect(fake.targets.get(targetId)!.rows.size).toBe(3);
  });

  it("stops a sync whose target was deleted, and asks for a new sign-in when the provider refuses it", async () => {
    await register("Margaret Hamilton");
    const connectionId = await connect();
    const syncId = await addSync(connectionId, ["name"]);
    await syncNow();
    fake.deleteTarget(await targetOf(syncId));
    await register("Katherine Johnson");
    await syncNow();
    expect(await prisma.integrationSync.findUniqueOrThrow({ where: { id: syncId } })).toMatchObject({ status: IntegrationSyncStatus.ERROR, lastError: "The spreadsheet was deleted or Yuyu lost access to it" });

    expect(await requestIntegrationResyncAction({ organisationSlug: orgSlug, syncId })).toEqual({ ok: true });
    fake.failNext("ensureTarget", "auth", { message: "Google no longer accepts this sign-in" });
    await syncNow();
    const connection = await prisma.integrationConnection.findUniqueOrThrow({ where: { id: connectionId } });
    expect(connection).toMatchObject({ status: IntegrationConnectionStatus.NEEDS_RECONNECT, lastError: "Google no longer accepts this sign-in" });
    expect(await prisma.auditEvent.count({ where: { action: "INTEGRATION_CONNECTION_NEEDS_RECONNECT", targetId: connectionId } })).toBe(1);
    // No sync of a connection that needs reconnecting is claimed, and new syncs are refused.
    expect(await syncNow()).toMatchObject({ synced: 0, failed: 0 });
    await expect(createIntegrationSyncAction({ organisationSlug: orgSlug, connectionId, eventId, columns: ["name"], acknowledgeOutsideRetention: true })).resolves.toEqual({ ok: false, error: "Connect this account again before adding a sync." });
  });

  it("backs off a connection the provider rate-limits", async () => {
    await register("Frances Allen");
    const connectionId = await connect();
    await addSync(connectionId, ["name"]);
    fake.failNext("ensureTarget", "rate_limited", { retryAfterMs: 120_000 });
    await syncNow();
    const connection = await prisma.integrationConnection.findUniqueOrThrow({ where: { id: connectionId } });
    expect(connection.backoffUntil!.getTime()).toBeGreaterThan(Date.now() + 60_000);
    expect(await syncNow()).toMatchObject({ synced: 0, failed: 0 });
  });

  it("rewrites everything on Resync and on a column change; adding columns needs a recent sign-in", async () => {
    fake = createFakeIntegrationAdapter({ resetClearsRows: true });
    setIntegrationAdapterForTests("GOOGLE_SHEETS", fake.adapter);
    await register("Hedy Lamarr", "None");
    await register("Joan Clarke", "Vegan");
    const connectionId = await connect();
    const syncId = await addSync(connectionId, ["name"]);
    await syncNow();
    const targetId = await targetOf(syncId);
    const before = [...fake.targets.get(targetId)!.rows.keys()];

    expect(await requestIntegrationResyncAction({ organisationSlug: orgSlug, syncId })).toEqual({ ok: true });
    await syncNow();
    expect(fake.calls.filter((call) => call.op === "prepareTarget")).toHaveLength(2);
    expect(fake.rowsOf(targetId)).toEqual([{ name: "Hedy Lamarr" }, { name: "Joan Clarke" }]);
    // The spreadsheet was cleared, so every row is new.
    expect([...fake.targets.get(targetId)!.rows.keys()].some((key) => before.includes(key))).toBe(false);

    as(adminId, { stale: true });
    const answer = answerColumnKey(dietaryFieldId);
    await expect(updateIntegrationSyncColumnsAction({ organisationSlug: orgSlug, syncId, columns: ["name", answer] })).resolves.toMatchObject({ ok: false, reauthRequired: true });
    as(adminId);
    expect(await updateIntegrationSyncColumnsAction({ organisationSlug: orgSlug, syncId, columns: ["name", answer] })).toEqual({ ok: true });
    await syncNow();
    expect(fake.targets.get(targetId)!.header.map((column) => column.header)).toEqual(["Name", "Dietary needs"]);
    expect(fake.rowsOf(targetId)).toEqual([{ name: "Hedy Lamarr", [answer]: "None" }, { name: "Joan Clarke", [answer]: "Vegan" }]);
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { action: "INTEGRATION_SYNC_COLUMNS_CHANGED", targetId: syncId } });
    expect(audit.metadata).toEqual({ provider: "GOOGLE_SHEETS", columnCount: 2, columns: "Name, Dietary needs", added: 1, removed: 0 });
    expect(JSON.stringify(audit.metadata)).not.toMatch(/Vegan|Lamarr/);

    // Removing a column needs no fresh sign-in.
    as(adminId, { stale: true });
    expect(await updateIntegrationSyncColumnsAction({ organisationSlug: orgSlug, syncId, columns: ["name"] })).toEqual({ ok: true });
  });

  it("refreshes an expired access token once, under a lease, and stores it encrypted", async () => {
    fake = createFakeIntegrationAdapter({ expiredAccessToken: ACCESS_TOKEN });
    setIntegrationAdapterForTests("GOOGLE_SHEETS", fake.adapter);
    await register("Radia Perlman");
    const connectionId = await connect();
    await addSync(connectionId, ["name"]);
    await syncNow();
    expect(fake.calls.filter((call) => call.op === "refresh")).toHaveLength(1);
    expect(fake.calls.filter((call) => call.op !== "refresh").every((call) => call.accessToken === `${ACCESS_TOKEN}-refreshed`)).toBe(true);
    const connection = await prisma.integrationConnection.findUniqueOrThrow({ where: { id: connectionId } });
    expect(decryptIntegrationCredentials(orgId, connection.credentialsEncrypted).accessToken).toBe(`${ACCESS_TOKEN}-refreshed`);
    expect(connection.credentialsEncrypted).not.toContain("refreshed");
    expect(connection.credentialsExpireAt).not.toBeNull();
    expect(connection.refreshingUntil).toBeNull();
  });

  it("asks for a new sign-in when the stored credentials cannot be read", async () => {
    await register("Shafi Goldwasser");
    const connectionId = await connect();
    await addSync(connectionId, ["name"]);
    // Ciphertext from another organisation (or an old key) does not decrypt here.
    await prisma.integrationConnection.update({ where: { id: connectionId }, data: { credentialsEncrypted: encryptIntegrationCredentials(otherOrgId, { accessToken: "elsewhere" }) } });
    await syncNow();
    expect(await prisma.integrationConnection.findUniqueOrThrow({ where: { id: connectionId } })).toMatchObject({ status: IntegrationConnectionStatus.NEEDS_RECONNECT });
    expect(fake.calls).toEqual([]);
  });

  it("leaves syncs waiting while a provider is not available", async () => {
    await register("Lynn Conway");
    const connectionId = await connect();
    const syncId = await addSync(connectionId, ["name"]);
    setIntegrationAdapterForTests("GOOGLE_SHEETS", createFakeIntegrationAdapter({ configured: false }).adapter);
    expect(await syncNow()).toEqual({ synced: 0, failed: 0, written: 0, deleted: 0 });
    expect(await prisma.integrationSync.findUniqueOrThrow({ where: { id: syncId } })).toMatchObject({ status: IntegrationSyncStatus.ACTIVE, consecutiveFailures: 0, targetId: null });
    expect((await loadIntegrationSettings(orgId)).availableProviders).not.toContain("GOOGLE_SHEETS");
  });

  it("rewrites an anonymised registration's row on the next sync", async () => {
    const rsvp = await register("Sophie Wilson", "Gluten free");
    const connectionId = await connect();
    const syncId = await addSync(connectionId, ["name", "email", answerColumnKey(dietaryFieldId)]);
    await syncNow();
    await prisma.$transaction((tx) => anonymiseRegistrations(tx, [rsvp.id]));
    expect(await prisma.integrationSyncRow.count({ where: { syncId, rsvpId: rsvp.id, dirty: true } })).toBe(1);
    await syncNow();
    const [row] = fake.rowsOf(await targetOf(syncId));
    expect(JSON.stringify(row)).not.toMatch(/Sophie|sophie-wilson|Gluten/);
  });

  it("disconnects: revokes the grant, deletes credentials and syncs, and says when revoking failed", async () => {
    await register("Ida Rhodes");
    const connectionId = await connect();
    const syncId = await addSync(connectionId, ["name"]);
    await syncNow();
    expect(await disconnectIntegrationAction({ organisationSlug: orgSlug, connectionId })).toEqual({ ok: true, data: { revoked: true } });
    expect(fake.revoked).toEqual([ACCESS_TOKEN]);
    await expect(prisma.integrationConnection.count({ where: { id: connectionId } })).resolves.toBe(0);
    await expect(prisma.integrationSync.count({ where: { id: syncId } })).resolves.toBe(0);
    await expect(prisma.integrationSyncRow.count({ where: { syncId } })).resolves.toBe(0);
    await expect(prisma.integrationQuotaWindow.count({ where: { key: `connection:${connectionId}` } })).resolves.toBe(0);
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { action: "INTEGRATION_DISCONNECTED", targetId: connectionId } });
    expect(audit.metadata).toEqual({ provider: "GOOGLE_SHEETS", revoked: true, syncCount: 1 });
    // What was copied stays in the outside service.
    expect(fake.targets.size).toBe(1);

    const second = await connect();
    fake.failNext("revoke", "transient");
    expect(await disconnectIntegrationAction({ organisationSlug: orgSlug, connectionId: second })).toEqual({ ok: true, data: { revoked: false } });
    await expect(prisma.integrationConnection.count({ where: { id: second } })).resolves.toBe(0);
    expect(await disconnectIntegrationAction({ organisationSlug: orgSlug, connectionId: second })).toEqual({ ok: false, error: "Integration not found." });
  });

  it("counts organisations with a connection on the super-admin Adoption page", async () => {
    const row = async () => (await loadFeatureAdoption()).features.find((feature) => feature.key === "integrations")!;
    const before = await row();
    const connectionId = await connect();
    await addSync(connectionId, ["name"]);
    const after = await row();
    expect(after).toMatchObject({ label: "Google Sheets and Notion sync", group: "Organisation" });
    expect(after.organisations).toBe(before.organisations + 1);
    expect(after.recent).toBe((before.recent ?? 0) + 1);
  });

  it("stops one sync without touching what was copied", async () => {
    await register("Annie Easley");
    const connectionId = await connect();
    const syncId = await addSync(connectionId, ["name"]);
    await syncNow();
    expect(await removeIntegrationSyncAction({ organisationSlug: orgSlug, syncId })).toEqual({ ok: true });
    await expect(prisma.integrationSyncRow.count({ where: { syncId } })).resolves.toBe(0);
    expect(fake.targets.size).toBe(1);
    expect(fake.calls.some((call) => call.op === "deleteRows")).toBe(false);
    expect(await prisma.auditEvent.count({ where: { action: "INTEGRATION_SYNC_REMOVED", targetId: syncId } })).toBe(1);
    await expect(prisma.integrationConnection.count({ where: { id: connectionId } })).resolves.toBe(1);
  });
});
