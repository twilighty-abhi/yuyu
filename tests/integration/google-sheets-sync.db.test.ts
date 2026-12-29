import { randomUUID } from "node:crypto";
import { EventPermission, EventPrivacyType, EventStatus, MembershipRole, RegistrationFieldType } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Google Sheets sync (docs/INTEGRATIONS.md, "Google Sheets", roadmap 7.2)
 * against a real PostgreSQL database, with an in-memory Google standing in
 * for Google's OAuth, Drive and Sheets endpoints (tests/helpers/fakeGoogleSheets.ts):
 * who may start and finish connecting (wrong role, other tenants, another
 * member's browser, stale or forged state), the instance switch, reconnecting,
 * and the real worker copying, updating and deleting rows, refreshing tokens,
 * reacting to a revoked grant or a deleted spreadsheet, and revoking on
 * Disconnect.
 */

const identity = vi.hoisted(() => ({ id: "", signedInAt: null as number | null }));
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id }, authenticatedAt: identity.signedInAt ?? Date.now() } : null) }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

process.env.MFA_ENCRYPTION_KEY ||= Buffer.alloc(32, 7).toString("base64");

import { prisma } from "@/lib/db";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import { encryptInstanceConfigSecret } from "@/lib/instanceConfigSecrets";
import { completeGoogleSheetsConnect, startGoogleSheetsConnect } from "@/lib/core/googleSheetsConnect";
import { setGoogleSheetsSyncEnabled } from "@/lib/core/googleSheetsSettings";
import { createIntegrationSyncAction, disconnectIntegrationAction, requestIntegrationResyncAction } from "@/app/actions/integrations";
import { availableIntegrationProviders, integrationConnectPaths } from "@/lib/integrations/adapters";
import { decryptIntegrationCredentials, encryptIntegrationCredentials } from "@/lib/integrations/credentials";
import { loadGoogleSheetsConfig } from "@/lib/integrations/google/config";
import { openOAuthState, sealOAuthState } from "@/lib/integrations/google/state";
import { KEY_COLUMN_HEADER } from "@/lib/integrations/google/sheets";
import { runIntegrationSyncBatch } from "@/lib/integrations/worker";
import { flushIntegrationMarks } from "@/lib/integrations/dirty";
import { answerColumnKey } from "@/lib/integrations/columns";
import { MAX_INTEGRATION_CONNECTIONS_PER_ORGANISATION } from "@/lib/integrations/providers";
import { submitRsvpCore } from "@/lib/rsvpCore";
import { cancelRsvpForUser } from "@/lib/core/rsvpCancel";
import { flushWebhookEmits } from "@/lib/webhooks/emit";
import { loadFeatureAdoption } from "@/lib/featureAdoption";
import { createFakeGoogleSheets, type FakeGoogleSheets } from "../helpers/fakeGoogleSheets";

const suffix = randomUUID().replace(/-/g, "").slice(0, 16);
const orgSlug = `gsheets-a-${suffix}`;
const otherOrgSlug = `gsheets-b-${suffix}`;
const CLIENT_ID = `client-${suffix}.apps.googleusercontent.test`;
const CLIENT_SECRET = `secret-${suffix}`;
const BASE_URL = "https://events.example.test";
let orgId = "";
let otherOrgId = "";
let ownerId = "";
let adminId = "";
let memberId = "";
let collaboratorId = "";
let otherAdminId = "";
let eventId = "";
let eventSlug = "";
let dietaryFieldId = "";
let google: FakeGoogleSheets;
let previousSettings: { googleClientId: string | null; googleClientSecretEncrypted: string | null; googleSheetsSyncEnabled: boolean } | null = null;
const previousBaseUrl = process.env.NEXT_PUBLIC_BASE_URL;

function as(userId: string, options: { stale?: boolean } = {}) {
  identity.id = userId;
  identity.signedInAt = options.stale ? Date.now() - 60 * 60_000 : null;
}

function actor(options: { stale?: boolean } = {}) {
  return { userId: identity.id || null, recentSignIn: !options.stale };
}

async function settle() {
  await flushWebhookEmits();
  await flushIntegrationMarks();
}

async function syncNow() {
  await prisma.integrationSync.updateMany({ data: { nextAttemptAt: new Date(Date.now() - 1000) } });
  await prisma.integrationQuotaWindow.deleteMany({});
  return runIntegrationSyncBatch({ limit: 50 });
}

/** Start connecting as `userId` and play Google's consent for `email`; returns the callback's redirect. */
async function connectThroughGoogle(userId: string, email: string, options: { organisation?: string; reconnect?: string; grant?: { scope?: string; refresh?: boolean } } = {}) {
  as(userId);
  const start = await startGoogleSheetsConnect(actor(), { organisation: options.organisation ?? orgSlug, ...(options.reconnect ? { reconnect: options.reconnect } : {}) });
  expect(start.state, start.redirect).toBeTruthy();
  const consent = new URL(start.redirect);
  const code = google.grantCode(email, consent.searchParams.get("code_challenge")!, options.grant);
  return completeGoogleSheetsConnect(userId, start.state, { state: consent.searchParams.get("state")!, code, scope: "https://www.googleapis.com/auth/drive.file", authuser: "0" });
}

async function register(name: string, dietary = "") {
  const email = `${name.toLowerCase().replace(/\s+/g, "-")}-${suffix}@example.test`;
  const result = await submitRsvpCore({ orgSlug, eventSlug, guestEmail: email, name, answers: dietary ? { dietary } : {} }, { userId: null });
  expect(result.ok, JSON.stringify(result)).toBe(true);
  await settle();
  return prisma.rSVP.findFirstOrThrow({ where: { eventId, guestEmail: email } });
}

async function setInstance(data: { googleSheetsSyncEnabled?: boolean; googleClientId?: string | null; googleClientSecretEncrypted?: string | null }) {
  await prisma.instanceSetting.upsert({ where: { id: INSTANCE_SETTINGS_ID }, create: { id: INSTANCE_SETTINGS_ID, ...data }, update: data });
}

describe.sequential("Google Sheets sync", () => {
  beforeAll(async () => {
    process.env.NEXT_PUBLIC_BASE_URL = BASE_URL;
    previousSettings = await prisma.instanceSetting.findUnique({ where: { id: INSTANCE_SETTINGS_ID }, select: { googleClientId: true, googleClientSecretEncrypted: true, googleSheetsSyncEnabled: true } });
    const [org, otherOrg] = await Promise.all([
      prisma.organisation.create({ data: { name: "Sheets A", slug: orgSlug } }),
      prisma.organisation.create({ data: { name: "Sheets B", slug: otherOrgSlug } }),
    ]);
    orgId = org.id;
    otherOrgId = otherOrg.id;
    const users = await Promise.all(
      ["owner", "admin", "member", "collab", "other-admin"].map((label) => prisma.user.create({ data: { name: `Sheets ${label}`, email: `gsheets-${label}-${suffix}@example.test`, emailVerified: new Date() } })),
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
    eventSlug = `gsheets-event-${suffix}`;
    const event = await prisma.event.create({
      data: {
        organisationId: orgId,
        title: "Fictional Robotics Meetup",
        slug: eventSlug,
        startDateTime: new Date("2031-03-01T10:00:00Z"),
        endDateTime: new Date("2031-03-01T12:00:00Z"),
        timezone: "UTC",
        status: EventStatus.PUBLISHED,
        privacyType: EventPrivacyType.PUBLIC,
        page: { create: { isPublished: true } },
        registrationForm: { create: { fields: { create: [{ key: "dietary", label: "Dietary needs", type: RegistrationFieldType.TEXT, sortOrder: 1 }] } } },
      },
      include: { registrationForm: { include: { fields: true } } },
    });
    eventId = event.id;
    dietaryFieldId = event.registrationForm!.fields[0]!.id;
    // Every event grant is still not an organisation permission.
    await prisma.eventCollaborator.create({ data: { eventId, userId: collaboratorId, permissions: Object.values(EventPermission) } });
  });

  beforeEach(async () => {
    google = createFakeGoogleSheets({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
    vi.stubGlobal("fetch", google.fetch);
    await setInstance({ googleSheetsSyncEnabled: true, googleClientId: CLIENT_ID, googleClientSecretEncrypted: encryptInstanceConfigSecret(CLIENT_SECRET, "googleClientSecret") });
    await prisma.integrationConnection.deleteMany({ where: { organisationId: { in: [orgId, otherOrgId] } } });
    await prisma.integrationQuotaWindow.deleteMany({});
    await prisma.rSVP.deleteMany({ where: { eventId } });
    as(adminId);
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    await settle();
    await prisma.instanceSetting.updateMany({
      where: { id: INSTANCE_SETTINGS_ID },
      data: previousSettings ?? { googleClientId: null, googleClientSecretEncrypted: null, googleSheetsSyncEnabled: false },
    });
    if (previousBaseUrl === undefined) delete process.env.NEXT_PUBLIC_BASE_URL;
    else process.env.NEXT_PUBLIC_BASE_URL = previousBaseUrl;
    await prisma.organisation.deleteMany({ where: { id: { in: [orgId, otherOrgId].filter(Boolean) } } });
    await prisma.user.deleteMany({ where: { email: { endsWith: `-${suffix}@example.test` } } });
    await prisma.$disconnect();
  });

  it("is available only when the super admin's switch, the Google client and a public address are all present", async () => {
    expect(await availableIntegrationProviders()).toContain("GOOGLE_SHEETS");
    expect((await integrationConnectPaths(orgSlug, [])).connect.GOOGLE_SHEETS).toBe(`/api/integrations/google-sheets/start?organisation=${orgSlug}`);
    expect((await loadGoogleSheetsConfig())?.redirectUri).toBe(`${BASE_URL}/api/integrations/google-sheets/callback`);

    await setInstance({ googleSheetsSyncEnabled: false });
    expect(await availableIntegrationProviders()).not.toContain("GOOGLE_SHEETS");
    expect(await startGoogleSheetsConnect(actor(), { organisation: orgSlug })).toEqual({ redirect: `/dashboard/${orgSlug}/settings/integrations?google=unavailable` });

    await setInstance({ googleSheetsSyncEnabled: true, googleClientSecretEncrypted: null });
    expect(await loadGoogleSheetsConfig()).toBeNull();
    // A secret saved under another key makes it unavailable instead of failing.
    await setInstance({ googleClientSecretEncrypted: "v1.not.readable.value" });
    expect(await loadGoogleSheetsConfig()).toBeNull();

    await setInstance({ googleClientSecretEncrypted: encryptInstanceConfigSecret(CLIENT_SECRET, "googleClientSecret") });
    delete process.env.NEXT_PUBLIC_BASE_URL;
    const authUrl = process.env.AUTH_URL;
    delete process.env.AUTH_URL;
    try {
      expect(await loadGoogleSheetsConfig()).toBeNull();
    } finally {
      process.env.NEXT_PUBLIC_BASE_URL = BASE_URL;
      if (authUrl !== undefined) process.env.AUTH_URL = authUrl;
    }
  });

  it("records the super admin's switch in the audit log", async () => {
    await setGoogleSheetsSyncEnabled(ownerId, false);
    expect((await prisma.instanceSetting.findUniqueOrThrow({ where: { id: INSTANCE_SETTINGS_ID } })).googleSheetsSyncEnabled).toBe(false);
    await setGoogleSheetsSyncEnabled(ownerId, true);
    const audits = await prisma.auditEvent.findMany({ where: { action: "GOOGLE_SHEETS_SYNC_SETTING_UPDATED", actorUserId: ownerId }, orderBy: { createdAt: "asc" } });
    expect(audits.map((audit) => (audit.metadata as { enabled: boolean }).enabled)).toEqual([false, true]);
  });

  it("starts only for owners and admins with a recent sign-in, never for members, collaborators or other tenants", async () => {
    for (const userId of [memberId, collaboratorId, otherAdminId]) {
      as(userId);
      const step = await startGoogleSheetsConnect(actor(), { organisation: orgSlug });
      expect(step).toEqual({ redirect: `/dashboard/${orgSlug}/settings/integrations?google=denied` });
    }
    as(adminId, { stale: true });
    expect(await startGoogleSheetsConnect(actor({ stale: true }), { organisation: orgSlug })).toEqual({ redirect: `/dashboard/${orgSlug}/settings/integrations?google=reauth` });
    as("");
    expect((await startGoogleSheetsConnect({ userId: null, recentSignIn: false }, { organisation: orgSlug })).redirect).toMatch(/^\/login\?callbackUrl=/);
    // Unknown parameters and malformed input go nowhere near Google.
    as(adminId);
    expect(await startGoogleSheetsConnect(actor(), { organisation: orgSlug, next: "https://evil.example" })).toEqual({ redirect: "/dashboard" });

    for (const userId of [ownerId, adminId]) {
      as(userId);
      const step = await startGoogleSheetsConnect(actor(), { organisation: orgSlug });
      const url = new URL(step.redirect);
      expect(url.origin).toBe("https://accounts.google.com");
      expect(url.searchParams.get("client_id")).toBe(CLIENT_ID);
      expect(url.searchParams.get("redirect_uri")).toBe(`${BASE_URL}/api/integrations/google-sheets/callback`);
      const sealed = openOAuthState(step.state);
      expect(sealed).toMatchObject({ userId, organisationId: orgId, reconnectId: null, state: url.searchParams.get("state") });
      // Neither the verifier nor the client secret is in Google's URL.
      expect(step.redirect).not.toContain(sealed!.verifier);
      expect(step.redirect).not.toContain(CLIENT_SECRET);
    }
    // Google is not contacted to start.
    expect(google.requests).toHaveLength(0);
  });

  it("connects: exchanges the code with PKCE, stores the tokens encrypted with the account address, and audits only the scope", async () => {
    const result = await connectThroughGoogle(adminId, "organiser@example.test");
    expect(result).toEqual({ redirect: `/dashboard/${orgSlug}/settings/integrations?google=connected` });
    const connection = await prisma.integrationConnection.findFirstOrThrow({ where: { organisationId: orgId } });
    expect(connection).toMatchObject({ provider: "GOOGLE_SHEETS", accountLabel: "organiser@example.test", scopes: ["https://www.googleapis.com/auth/drive.file"], status: "ACTIVE", connectedByUserId: adminId });
    const credentials = decryptIntegrationCredentials(orgId, connection.credentialsEncrypted);
    expect(google.accessTokens.has(credentials.accessToken)).toBe(true);
    expect(google.refreshTokens.has(credentials.refreshToken!)).toBe(true);
    expect(connection.credentialsEncrypted).not.toContain(credentials.accessToken);
    expect(connection.credentialsExpireAt!.getTime()).toBeGreaterThan(Date.now());
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { action: "INTEGRATION_CONNECTED", targetId: connection.id } });
    expect(JSON.stringify(audit.metadata)).not.toContain(credentials.accessToken);
    expect(JSON.stringify(audit.metadata)).not.toContain("organiser@example.test");
    expect(audit.metadata).toMatchObject({ provider: "GOOGLE_SHEETS", scopes: "https://www.googleapis.com/auth/drive.file" });
    // The Adoption page counts organisations with a Google account connected.
    const adoption = await loadFeatureAdoption();
    expect(adoption.features.find((row) => row.key === "googleSheets")?.organisations).toBeGreaterThanOrEqual(1);
  });

  it("refuses another member's browser, a forged or reused state, an old attempt, and a demoted admin", async () => {
    as(adminId);
    const start = await startGoogleSheetsConnect(actor(), { organisation: orgSlug });
    const consent = new URL(start.redirect);
    const state = consent.searchParams.get("state")!;
    const code = () => google.grantCode("organiser@example.test", consent.searchParams.get("code_challenge")!);
    const settingsPath = `/dashboard/${orgSlug}/settings/integrations`;

    // Same cookie, different signed-in member (or nobody).
    expect(await completeGoogleSheetsConnect(ownerId, start.state, { state, code: code() })).toEqual({ redirect: `${settingsPath}?google=failed` });
    expect(await completeGoogleSheetsConnect(null, start.state, { state, code: code() })).toEqual({ redirect: `${settingsPath}?google=failed` });
    // Forged state, missing cookie, tampered cookie.
    expect(await completeGoogleSheetsConnect(adminId, start.state, { state: "A".repeat(43), code: code() })).toEqual({ redirect: `${settingsPath}?google=failed` });
    expect(await completeGoogleSheetsConnect(adminId, undefined, { state, code: code() })).toEqual({ redirect: "/dashboard" });
    expect(await completeGoogleSheetsConnect(adminId, `${start.state!.slice(0, -3)}abc`, { state, code: code() })).toEqual({ redirect: "/dashboard" });
    // An attempt older than ten minutes.
    const old = sealOAuthState({ ...openOAuthState(start.state)!, issuedAt: Date.now() - 11 * 60_000 });
    expect(await completeGoogleSheetsConnect(adminId, old, { state, code: code() })).toEqual({ redirect: `${settingsPath}?google=expired` });
    // Cancelled on Google's screen.
    expect(await completeGoogleSheetsConnect(adminId, start.state, { state, error: "access_denied" })).toEqual({ redirect: `${settingsPath}?google=cancelled` });
    // A cookie for another organisation's admin cannot be replayed by this one.
    as(otherAdminId);
    const otherStart = await startGoogleSheetsConnect(actor(), { organisation: otherOrgSlug });
    const otherState = new URL(otherStart.redirect).searchParams.get("state")!;
    expect((await completeGoogleSheetsConnect(adminId, otherStart.state, { state: otherState, code: code() })).redirect).toBe(`/dashboard/${otherOrgSlug}/settings/integrations?google=failed`);

    // Demoted between consent and callback.
    await prisma.membership.update({ where: { userId_organisationId: { userId: adminId, organisationId: orgId } }, data: { role: MembershipRole.MEMBER } });
    try {
      expect(await completeGoogleSheetsConnect(adminId, start.state, { state, code: code() })).toEqual({ redirect: `${settingsPath}?google=denied` });
    } finally {
      await prisma.membership.update({ where: { userId_organisationId: { userId: adminId, organisationId: orgId } }, data: { role: MembershipRole.ADMIN } });
    }
    // The switch turned off in the meantime.
    await setInstance({ googleSheetsSyncEnabled: false });
    expect(await completeGoogleSheetsConnect(adminId, start.state, { state, code: code() })).toEqual({ redirect: `${settingsPath}?google=unavailable` });
    expect(await prisma.integrationConnection.count({ where: { organisationId: { in: [orgId, otherOrgId] } } })).toBe(0);
    // No code was ever exchanged.
    expect(google.requests.filter((request) => request.url.endsWith("/token"))).toHaveLength(0);
  });

  it("refuses a grant without the Drive permission or a refresh token, and a code Google rejects", async () => {
    expect((await connectThroughGoogle(adminId, "organiser@example.test", { grant: { scope: "openid email" } })).redirect).toMatch(/google=scope$/);
    expect((await connectThroughGoogle(adminId, "organiser@example.test", { grant: { refresh: false } })).redirect).toMatch(/google=failed$/);
    as(adminId);
    const start = await startGoogleSheetsConnect(actor(), { organisation: orgSlug });
    const state = new URL(start.redirect).searchParams.get("state")!;
    expect((await completeGoogleSheetsConnect(adminId, start.state, { state, code: "4/unknown" })).redirect).toMatch(/google=failed$/);
    expect(await prisma.integrationConnection.count({ where: { organisationId: orgId } })).toBe(0);
  });

  it("reconnects in place, keeping the syncs, and refuses another organisation's connection id", async () => {
    await connectThroughGoogle(adminId, "organiser@example.test");
    const connection = await prisma.integrationConnection.findFirstOrThrow({ where: { organisationId: orgId } });
    const sync = await createIntegrationSyncAction({ organisationSlug: orgSlug, connectionId: connection.id, eventId, columns: ["name"], acknowledgeOutsideRetention: true });
    expect(sync.ok).toBe(true);
    await prisma.integrationConnection.update({ where: { id: connection.id }, data: { status: "NEEDS_RECONNECT", lastError: "Google refused Yuyu's access; connect the account again" } });
    expect((await integrationConnectPaths(orgSlug, [{ id: connection.id, provider: "GOOGLE_SHEETS" }])).reconnect[connection.id]).toBe(`/api/integrations/google-sheets/start?organisation=${orgSlug}&reconnect=${connection.id}`);

    expect(await connectThroughGoogle(ownerId, "organiser@example.test", { reconnect: connection.id })).toEqual({ redirect: `/dashboard/${orgSlug}/settings/integrations?google=reconnected` });
    const after = await prisma.integrationConnection.findUniqueOrThrow({ where: { id: connection.id }, include: { _count: { select: { syncs: true } } } });
    expect(after).toMatchObject({ status: "ACTIVE", lastError: null, connectedByUserId: ownerId });
    expect(after._count.syncs).toBe(1);
    expect(await prisma.integrationConnection.count({ where: { organisationId: orgId } })).toBe(1);
    expect(await prisma.auditEvent.count({ where: { action: "INTEGRATION_RECONNECTED", targetId: connection.id } })).toBe(1);

    as(otherAdminId);
    expect(await startGoogleSheetsConnect(actor(), { organisation: otherOrgSlug, reconnect: connection.id })).toEqual({ redirect: `/dashboard/${otherOrgSlug}/settings/integrations?google=not-found` });
  });

  it("stops at the connection limit before sending anyone to Google", async () => {
    await prisma.integrationConnection.createMany({
      data: Array.from({ length: MAX_INTEGRATION_CONNECTIONS_PER_ORGANISATION }, () => ({
        organisationId: orgId,
        provider: "GOOGLE_SHEETS" as const,
        accountLabel: "full@example.test",
        credentialsEncrypted: encryptIntegrationCredentials(orgId, { accessToken: "placeholder" }),
        connectedByUserId: adminId,
      })),
    });
    expect(await startGoogleSheetsConnect(actor(), { organisation: orgSlug })).toEqual({ redirect: `/dashboard/${orgSlug}/settings/integrations?google=limit` });
  });

  it("copies registrations to a new spreadsheet and keeps it in step: edits, cancellations, Resync and column changes", async () => {
    await connectThroughGoogle(adminId, "organiser@example.test");
    const connection = await prisma.integrationConnection.findFirstOrThrow({ where: { organisationId: orgId } });
    const ada = await register("Ada Example", "Vegetarian");
    const grace = await register("Grace Example", "=IMPORTXML(\"https://example.test\")");
    as(adminId);
    const created = await createIntegrationSyncAction({ organisationSlug: orgSlug, connectionId: connection.id, eventId, columns: ["name", "email", answerColumnKey(dietaryFieldId)], acknowledgeOutsideRetention: true });
    expect(created.ok).toBe(true);
    const syncId = created.ok ? created.data!.syncId : "";

    await syncNow();
    const sync = await prisma.integrationSync.findUniqueOrThrow({ where: { id: syncId } });
    expect(sync.status).toBe("ACTIVE");
    expect(sync.lastError).toBeNull();
    expect(sync.targetUrl).toBe(`https://docs.google.com/spreadsheets/d/${sync.targetId}/edit`);
    expect(sync.targetLabel).toBe("Fictional Robotics Meetup registrations");
    const spreadsheetId = sync.targetId!;
    expect(google.header(spreadsheetId)).toEqual([KEY_COLUMN_HEADER, "Name", "Email", "Dietary needs"]);
    const rows = google.rows(spreadsheetId);
    expect(rows.map((row) => row.slice(1)).sort()).toEqual([
      ["Ada Example", ada.guestEmail, "Vegetarian"],
      ["Grace Example", grace.guestEmail, "=IMPORTXML(\"https://example.test\")"],
    ]);
    // The key column holds the row map's ids, never a registration id.
    const rowIds = (await prisma.integrationSyncRow.findMany({ where: { syncId } })).map((row) => row.id).sort();
    expect(rows.map((row) => row[0]).sort()).toEqual(rowIds);
    expect(rows.flat()).not.toContain(ada.id);
    expect(google.sheet(spreadsheetId)!.hiddenColumns.has(0)).toBe(true);

    // A cancellation deletes the guest's row on the next pass.
    expect(await cancelRsvpForUser(null, { checkInToken: grace.checkInToken })).toMatchObject({ ok: true });
    await settle();
    await syncNow();
    expect(google.rows(spreadsheetId).map((row) => row[1])).toEqual(["Ada Example"]);

    // Resync with fewer columns rewrites the whole tab.
    as(adminId);
    const resync = await requestIntegrationResyncAction({ organisationSlug: orgSlug, syncId });
    expect(resync.ok).toBe(true);
    await prisma.integrationSync.update({ where: { id: syncId }, data: { columns: ["name"] } });
    await syncNow();
    expect(google.header(spreadsheetId)).toEqual([KEY_COLUMN_HEADER, "Name"]);
    expect(google.rows(spreadsheetId).map((row) => row.slice(1))).toEqual([["Ada Example"]]);
    // Only Google's fixed hosts were called, with tokens in headers only.
    for (const request of google.requests) {
      expect(["oauth2.googleapis.com", "sheets.googleapis.com", "www.googleapis.com"]).toContain(new URL(request.url).host);
      expect(request.url).not.toMatch(/ya29\.|1\/\/fake-refresh/);
    }
  });

  it("refreshes an expired access token once, keeps the refresh token, and asks to reconnect when Google revokes the grant", async () => {
    await connectThroughGoogle(adminId, "organiser@example.test");
    const connection = await prisma.integrationConnection.findFirstOrThrow({ where: { organisationId: orgId } });
    const original = decryptIntegrationCredentials(orgId, connection.credentialsEncrypted);
    await prisma.integrationConnection.update({
      where: { id: connection.id },
      data: { credentialsEncrypted: encryptIntegrationCredentials(orgId, { ...original, expiresAt: new Date(Date.now() - 1000).toISOString() }) },
    });
    await register("Ada Example");
    as(adminId);
    await createIntegrationSyncAction({ organisationSlug: orgSlug, connectionId: connection.id, eventId, columns: ["name"], acknowledgeOutsideRetention: true });
    await syncNow();
    const refreshed = decryptIntegrationCredentials(orgId, (await prisma.integrationConnection.findUniqueOrThrow({ where: { id: connection.id } })).credentialsEncrypted);
    expect(refreshed.accessToken).not.toBe(original.accessToken);
    expect(refreshed.refreshToken).toBe(original.refreshToken);
    expect(google.requests.filter((request) => request.body.includes("grant_type=refresh_token"))).toHaveLength(1);
    const sync = await prisma.integrationSync.findFirstOrThrow({ where: { connectionId: connection.id } });
    expect(google.rows(sync.targetId!)).toHaveLength(1);

    // The person removes Yuyu's access at Google: the rejected token is
    // renewed once, the refresh is refused, and the connection needs connecting again.
    google.accessTokens.clear();
    google.refreshTokens.clear();
    await register("Grace Example");
    await syncNow();
    expect((await prisma.integrationConnection.findUniqueOrThrow({ where: { id: connection.id } })).status).toBe("ACTIVE");
    await syncNow();
    const after = await prisma.integrationConnection.findUniqueOrThrow({ where: { id: connection.id } });
    expect(after.status).toBe("NEEDS_RECONNECT");
    expect(after.lastError).toMatch(/connect the account again/);
    expect(await prisma.auditEvent.count({ where: { action: "INTEGRATION_CONNECTION_NEEDS_RECONNECT", targetId: connection.id } })).toBe(1);
  });

  it("renews an access token Google rejects before its stated expiry instead of asking to reconnect", async () => {
    await connectThroughGoogle(adminId, "organiser@example.test");
    const connection = await prisma.integrationConnection.findFirstOrThrow({ where: { organisationId: orgId } });
    const original = decryptIntegrationCredentials(orgId, connection.credentialsEncrypted);
    await register("Ada Example");
    as(adminId);
    const created = await createIntegrationSyncAction({ organisationSlug: orgSlug, connectionId: connection.id, eventId, columns: ["name"], acknowledgeOutsideRetention: true });
    const syncId = created.ok ? created.data!.syncId : "";

    // Google drops the access token early; the refresh token still works.
    google.accessTokens.clear();
    await syncNow();
    const waiting = await prisma.integrationConnection.findUniqueOrThrow({ where: { id: connection.id } });
    expect(waiting.status).toBe("ACTIVE");
    expect(waiting.credentialsExpireAt!.getTime()).toBeLessThan(Date.now());
    expect(decryptIntegrationCredentials(orgId, waiting.credentialsEncrypted).refreshToken).toBe(original.refreshToken);

    await syncNow();
    const renewed = await prisma.integrationConnection.findUniqueOrThrow({ where: { id: connection.id } });
    expect(renewed.status).toBe("ACTIVE");
    expect(decryptIntegrationCredentials(orgId, renewed.credentialsEncrypted).accessToken).not.toBe(original.accessToken);
    const sync = await prisma.integrationSync.findUniqueOrThrow({ where: { id: syncId } });
    expect(sync.status).toBe("ACTIVE");
    expect(google.rows(sync.targetId!).map((row) => row[1])).toEqual(["Ada Example"]);
    expect(await prisma.auditEvent.count({ where: { action: "INTEGRATION_CONNECTION_NEEDS_RECONNECT", targetId: connection.id } })).toBe(0);
  });

  it("deletes the row of a registration removed after a write that failed part-way", async () => {
    await connectThroughGoogle(adminId, "organiser@example.test");
    const connection = await prisma.integrationConnection.findFirstOrThrow({ where: { organisationId: orgId } });
    // More than one batchUpdate's worth of rows (50), so a pass writes in two requests.
    await prisma.rSVP.createMany({
      data: Array.from({ length: 60 }, (_, index) => {
        const email = `bulk-${index}-${suffix}@example.test`;
        return { eventId, guestName: `Guest ${index}`, guestEmail: email, attendeeKey: `guest:${email}` };
      }),
    });
    as(adminId);
    const created = await createIntegrationSyncAction({ organisationSlug: orgSlug, connectionId: connection.id, eventId, columns: ["name"], acknowledgeOutsideRetention: true });
    const syncId = created.ok ? created.data!.syncId : "";

    // The first row request lands; the second fails.
    let rowWrites = 0;
    google.failNext((request) => request.url.includes(":batchUpdate") && request.body.includes("appendCells") && ++rowWrites === 2, 503, { error: { status: "UNAVAILABLE" } });
    await syncNow();
    const sync = await prisma.integrationSync.findUniqueOrThrow({ where: { id: syncId } });
    const written = google.rows(sync.targetId!);
    expect(written.length).toBeGreaterThan(0);
    expect(written.length).toBeLessThan(60);
    // No row id was stored for the rows that did land.
    expect(await prisma.integrationSyncRow.count({ where: { syncId, externalId: { not: null } } })).toBe(0);

    // One of the rows already in the sheet loses its registration before the next pass.
    const landedKey = written[0]![0]!;
    const landed = await prisma.integrationSyncRow.findUniqueOrThrow({ where: { id: landedKey } });
    await prisma.rSVP.delete({ where: { id: landed.rsvpId! } });
    await syncNow();
    const after = google.rows(sync.targetId!);
    expect(after.map((row) => row[0])).not.toContain(landedKey);
    expect(after).toHaveLength(59);
    expect(new Set(after.map((row) => row[0])).size).toBe(59);
    expect(await prisma.integrationSyncRow.count({ where: { syncId } })).toBe(59);
  });

  it("stops a sync whose spreadsheet was deleted, and Resync starts a new spreadsheet", async () => {
    await connectThroughGoogle(adminId, "organiser@example.test");
    const connection = await prisma.integrationConnection.findFirstOrThrow({ where: { organisationId: orgId } });
    await register("Ada Example");
    as(adminId);
    const created = await createIntegrationSyncAction({ organisationSlug: orgSlug, connectionId: connection.id, eventId, columns: ["name"], acknowledgeOutsideRetention: true });
    const syncId = created.ok ? created.data!.syncId : "";
    await syncNow();
    const first = (await prisma.integrationSync.findUniqueOrThrow({ where: { id: syncId } })).targetId!;
    google.spreadsheets.delete(first);
    await register("Grace Example");
    await syncNow();
    const stopped = await prisma.integrationSync.findUniqueOrThrow({ where: { id: syncId } });
    expect(stopped.status).toBe("ERROR");
    expect(stopped.lastError).toMatch(/Resync to start a new spreadsheet/);

    as(adminId);
    await requestIntegrationResyncAction({ organisationSlug: orgSlug, syncId });
    await syncNow();
    const resumed = await prisma.integrationSync.findUniqueOrThrow({ where: { id: syncId } });
    expect(resumed.status).toBe("ACTIVE");
    expect(resumed.targetId).not.toBe(first);
    expect(google.rows(resumed.targetId!).map((row) => row[1]).sort()).toEqual(["Ada Example", "Grace Example"]);
  });

  it("revokes the grant at Google on Disconnect and deletes the stored tokens", async () => {
    await connectThroughGoogle(adminId, "organiser@example.test");
    const connection = await prisma.integrationConnection.findFirstOrThrow({ where: { organisationId: orgId } });
    const credentials = decryptIntegrationCredentials(orgId, connection.credentialsEncrypted);
    as(memberId);
    expect((await disconnectIntegrationAction({ organisationSlug: orgSlug, connectionId: connection.id })).ok).toBe(false);
    as(otherAdminId);
    expect((await disconnectIntegrationAction({ organisationSlug: otherOrgSlug, connectionId: connection.id })).ok).toBe(false);
    expect(google.revoked).toHaveLength(0);
    as(adminId);
    const result = await disconnectIntegrationAction({ organisationSlug: orgSlug, connectionId: connection.id });
    expect(result).toEqual({ ok: true, data: { revoked: true } });
    expect(google.revoked).toEqual([credentials.refreshToken]);
    expect(await prisma.integrationConnection.count({ where: { id: connection.id } })).toBe(0);
  });
});
