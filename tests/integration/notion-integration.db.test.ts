import { randomUUID } from "node:crypto";
import { EventPermission, EventPrivacyType, EventStatus, MembershipRole } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Notion sync (docs/INTEGRATIONS.md, "Notion"; roadmap 7.2) against a real
 * PostgreSQL database and an in-memory Notion API (tests/helpers/fakeNotionApi.ts):
 * connecting with an internal integration token and with OAuth (state,
 * same member and sign-in, page access, revocation of unusable grants),
 * wrong-role and cross-tenant refusals, Connect again, the instance's Notion
 * app settings, and the real adapter driven by the worker: a database in
 * the chosen page, one page per registration, edits in place, removed
 * registrations archived, Resync and disconnect.
 */

const identity = vi.hoisted(() => ({ id: "", signedInAt: null as number | null }));
vi.mock("@/lib/auth", () => ({ auth: async () => (identity.id ? { user: { id: identity.id }, authenticatedAt: identity.signedInAt ?? Date.now() } : null) }));
vi.mock("@/lib/actionRateLimit", () => ({ isActionRateLimited: async () => false, isUserRateLimited: async () => false, isRegistrationRateLimited: async () => false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

process.env.MFA_ENCRYPTION_KEY ||= Buffer.alloc(32, 7).toString("base64");
process.env.AUTH_SECRET ||= "notion-integration-test-secret-0123456789";
process.env.NEXT_PUBLIC_BASE_URL ||= "https://events.example.test";

import { prisma } from "@/lib/db";
import { INSTANCE_SETTINGS_ID } from "@/lib/instanceSettings";
import { createIntegrationSyncAction, disconnectIntegrationAction, requestIntegrationResyncAction, updateIntegrationSyncColumnsAction } from "@/app/actions/integrations";
import { completeNotionOAuth, connectNotionWithToken, startNotionOAuth, type NotionConnectActor } from "@/lib/core/notionIntegration";
import { removeNotionAppSettings, saveNotionAppSettings } from "@/lib/core/notionAppSettings";
import { getNotionAppStatus } from "@/lib/integrations/notion/settings";
import { forgetNotionSchemaCacheForTests } from "@/lib/integrations/notion/adapter";
import { decryptIntegrationCredentials } from "@/lib/integrations/credentials";
import { loadIntegrationSettings } from "@/lib/integrations/queries";
import { runIntegrationSyncBatch } from "@/lib/integrations/worker";
import { flushIntegrationMarks } from "@/lib/integrations/dirty";
import { answerColumnKey } from "@/lib/integrations/columns";
import { submitRsvpCore } from "@/lib/rsvpCore";
import { cancelRsvpForUser } from "@/lib/core/rsvpCancel";
import { updateRsvpRegistrationForUser } from "@/lib/core/rsvpAdmin";
import { flushWebhookEmits } from "@/lib/webhooks/emit";
import { loadFeatureAdoption } from "@/lib/featureAdoption";
import { createFakeNotionApi, type FakeNotionApi } from "../helpers/fakeNotionApi";

const suffix = randomUUID().replace(/-/g, "").slice(0, 16);
const orgSlug = `notion-a-${suffix}`;
const otherOrgSlug = `notion-b-${suffix}`;
const TOKEN = `ntn_${suffix}internaltoken`;
const OTHER_TOKEN = `ntn_${suffix}othertoken000`;
const OAUTH_TOKEN = `oauth_${suffix}granted00000`;
const SECOND_OAUTH_TOKEN = `oauth_${suffix}granted11111`;
const APP = { clientId: "0123abcd-0000-4000-8000-00000000abcd", clientSecret: `secret_${suffix}appsecret000` };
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
let notion: FakeNotionApi;
let parentPageId = "";
let signedInAt = 0;
let savedInstanceRow: { notionClientId: string | null; notionClientSecretEncrypted: string | null } | null = null;

function actor(userId: string, options: { stale?: boolean } = {}): NotionConnectActor {
  identity.id = userId;
  identity.signedInAt = signedInAt;
  return { userId, recentSignIn: !options.stale, authenticatedAt: signedInAt };
}

function pageLink(id = parentPageId) {
  return `https://www.notion.so/fictional/Event-registrations-${id}`;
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

async function register(name: string, dietary = "") {
  const email = `${name.toLowerCase().replace(/\s+/g, "-")}-${suffix}@example.test`;
  const result = await submitRsvpCore({ orgSlug, eventSlug, guestEmail: email, name, answers: dietary ? { dietary } : {} }, { userId: null });
  expect(result.ok, JSON.stringify(result)).toBe(true);
  await settle();
  return prisma.rSVP.findFirstOrThrow({ where: { eventId, guestEmail: email } });
}

async function connectWithToken(userId = adminId) {
  const result = await connectNotionWithToken(actor(userId), { organisationSlug: orgSlug, pageLink: pageLink(), token: TOKEN });
  if (!result.ok) throw new Error(`connect failed: ${result.error}`);
  return result.data!.connectionId;
}

describe.sequential("Notion sync", () => {
  beforeAll(async () => {
    savedInstanceRow = await prisma.instanceSetting.findUnique({ where: { id: INSTANCE_SETTINGS_ID }, select: { notionClientId: true, notionClientSecretEncrypted: true } });
    const [org, otherOrg] = await Promise.all([
      prisma.organisation.create({ data: { name: "Notion A", slug: orgSlug } }),
      prisma.organisation.create({ data: { name: "Notion B", slug: otherOrgSlug } }),
    ]);
    orgId = org.id;
    otherOrgId = otherOrg.id;
    const users = await Promise.all(
      ["owner", "admin", "member", "collab", "other-admin"].map((label) => prisma.user.create({ data: { name: `Notion ${label}`, email: `notion-${label}-${suffix}@example.test`, emailVerified: new Date() } })),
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
    eventSlug = `notion-event-${suffix}`;
    const event = await prisma.event.create({
      data: {
        organisationId: orgId,
        title: "Notion meetup",
        slug: eventSlug,
        startDateTime: new Date("2031-04-01T10:00:00Z"),
        endDateTime: new Date("2031-04-01T12:00:00Z"),
        timezone: "UTC",
        status: EventStatus.PUBLISHED,
        privacyType: EventPrivacyType.PUBLIC,
        page: { create: { isPublished: true } },
        registrationForm: { create: { fields: { create: [{ key: "dietary", label: "Dietary needs", type: "TEXT", sortOrder: 1 }] } } },
      },
      include: { registrationForm: { include: { fields: true } } },
    });
    eventId = event.id;
    dietaryFieldId = event.registrationForm!.fields[0]!.id;
    await prisma.eventCollaborator.create({ data: { eventId, userId: collaboratorId, permissions: Object.values(EventPermission) } });
  });

  beforeEach(async () => {
    signedInAt = Date.now();
    forgetNotionSchemaCacheForTests();
    notion = createFakeNotionApi({ tokens: [TOKEN, OTHER_TOKEN], app: APP });
    parentPageId = notion.addPage("Event registrations", [TOKEN]);
    vi.stubGlobal("fetch", notion.handler);
    await prisma.integrationConnection.deleteMany({ where: { organisationId: { in: [orgId, otherOrgId] } } });
    await prisma.integrationQuotaWindow.deleteMany({});
    await prisma.rSVP.deleteMany({ where: { eventId } });
    await removeNotionAppSettings();
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    await settle();
    if (savedInstanceRow) await prisma.instanceSetting.update({ where: { id: INSTANCE_SETTINGS_ID }, data: savedInstanceRow });
    await prisma.organisation.deleteMany({ where: { id: { in: [orgId, otherOrgId].filter(Boolean) } } });
    await prisma.user.deleteMany({ where: { email: { endsWith: `-${suffix}@example.test` } } });
    await prisma.$disconnect();
  });

  it("connects with an internal integration token, stored encrypted and never shown or audited", async () => {
    const connectionId = await connectWithToken();
    const stored = await prisma.integrationConnection.findUniqueOrThrow({ where: { id: connectionId } });
    expect(stored).toMatchObject({ provider: "NOTION", status: "ACTIVE", accountLabel: "Fictional Makers · Event registrations", scopes: ["Internal integration"], connectedByUserId: adminId });
    expect(stored.credentialsEncrypted).not.toContain(TOKEN);
    expect(decryptIntegrationCredentials(orgId, stored.credentialsEncrypted)).toEqual({ accessToken: TOKEN, extra: { mode: "internal", parentPageId } });
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { action: "INTEGRATION_CONNECTED", targetId: connectionId } });
    expect(JSON.stringify(audit.metadata)).not.toContain(TOKEN);
    expect(JSON.stringify(audit.metadata)).not.toContain("Fictional");
    expect(JSON.stringify(await loadIntegrationSettings(orgId))).not.toContain(TOKEN);
    expect((await loadIntegrationSettings(orgId)).availableProviders).toContain("NOTION");
    // Counted on the super-admin Adoption page.
    expect((await loadFeatureAdoption()).features.find((feature) => feature.key === "notionSync")!.organisations).toBeGreaterThanOrEqual(1);
  });

  it("refuses members, co-organisers, other organisations' admins, signed-out callers and stale sign-ins before calling Notion", async () => {
    const refusal = { ok: false, error: "Only organisation owners and admins can manage integrations." };
    for (const userId of [memberId, collaboratorId, otherAdminId]) {
      await expect(connectNotionWithToken(actor(userId), { organisationSlug: orgSlug, pageLink: pageLink(), token: TOKEN })).resolves.toEqual(refusal);
      await expect(startNotionOAuth(actor(userId), { organisationSlug: orgSlug, pageLink: pageLink() })).resolves.toEqual(refusal);
    }
    await expect(connectNotionWithToken({ userId: null, recentSignIn: false, authenticatedAt: null }, { organisationSlug: orgSlug, pageLink: pageLink(), token: TOKEN })).resolves.toMatchObject({ ok: false, error: "You must be signed in." });
    await expect(connectNotionWithToken(actor(adminId, { stale: true }), { organisationSlug: orgSlug, pageLink: pageLink(), token: TOKEN })).resolves.toMatchObject({ ok: false, reauthRequired: true });
    expect(notion.requests).toEqual([]);
    expect(await prisma.integrationConnection.count({ where: { organisationId: { in: [orgId, otherOrgId] } } })).toBe(0);
  });

  it("explains a wrong link, a refused token and a page that is not shared, and saves nothing", async () => {
    await expect(connectNotionWithToken(actor(adminId), { organisationSlug: orgSlug, pageLink: "https://example.test/not-notion", token: TOKEN })).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/link of a Notion page/) });
    await expect(connectNotionWithToken(actor(adminId), { organisationSlug: orgSlug, pageLink: pageLink(), token: `ntn_${suffix}unknown000000` })).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/didn't accept this token/) });
    await expect(connectNotionWithToken(actor(adminId), { organisationSlug: orgSlug, pageLink: pageLink(), token: OTHER_TOKEN })).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/can't open that page/) });
    await expect(connectNotionWithToken(actor(adminId), { organisationSlug: orgSlug, pageLink: pageLink(), token: "short" })).resolves.toMatchObject({ ok: false });
    expect(await prisma.integrationConnection.count({ where: { organisationId: orgId } })).toBe(0);
  });

  it("connects again in place, keeping the page when no link is given; other tenants' and other providers' ids are refused", async () => {
    const connectionId = await connectWithToken();
    await prisma.integrationConnection.update({ where: { id: connectionId }, data: { status: "NEEDS_RECONNECT" } });
    await expect(connectNotionWithToken(actor(adminId), { organisationSlug: orgSlug, token: TOKEN, reconnectId: connectionId })).resolves.toEqual({ ok: true, data: { connectionId } });
    const stored = await prisma.integrationConnection.findUniqueOrThrow({ where: { id: connectionId } });
    expect(stored.status).toBe("ACTIVE");
    expect(decryptIntegrationCredentials(orgId, stored.credentialsEncrypted).extra?.parentPageId).toBe(parentPageId);
    expect(await prisma.auditEvent.count({ where: { action: "INTEGRATION_RECONNECTED", targetId: connectionId } })).toBe(1);

    // Another organisation's admin cannot overwrite it from their own organisation.
    await expect(connectNotionWithToken(actor(otherAdminId), { organisationSlug: otherOrgSlug, token: TOKEN, pageLink: pageLink(), reconnectId: connectionId })).resolves.toEqual({ ok: false, error: "Integration not found." });
    // A Google Sheets connection is not a Notion one.
    const sheets = await prisma.integrationConnection.create({ data: { organisationId: orgId, provider: "GOOGLE_SHEETS", credentialsEncrypted: "v1.x.y.z", connectedByUserId: adminId } });
    await expect(connectNotionWithToken(actor(adminId), { organisationSlug: orgSlug, token: TOKEN, pageLink: pageLink(), reconnectId: sheets.id })).resolves.toEqual({ ok: false, error: "Integration not found." });
  });

  it("keeps the Notion app write-only and offers OAuth only when it is complete", async () => {
    await expect(startNotionOAuth(actor(adminId), { organisationSlug: orgSlug, pageLink: pageLink() })).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/not set up/) });
    await expect(saveNotionAppSettings({ clientId: "not-a-uuid", clientSecret: APP.clientSecret })).resolves.toMatchObject({ ok: false });
    await expect(saveNotionAppSettings({ clientId: APP.clientId })).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/secret/) });
    await expect(saveNotionAppSettings(APP)).resolves.toEqual({ ok: true, audit: { clientId: APP.clientId, secretChanged: true } });
    const row = await prisma.instanceSetting.findUniqueOrThrow({ where: { id: INSTANCE_SETTINGS_ID } });
    expect(row.notionClientSecretEncrypted).not.toContain(APP.clientSecret);
    const status = await getNotionAppStatus();
    expect(status).toEqual({ configured: true, clientId: APP.clientId, hasSecret: true, secretUnreadable: false });
    expect(JSON.stringify(status)).not.toContain(APP.clientSecret);
    // The client ID alone can be corrected; the secret is kept.
    await expect(saveNotionAppSettings({ clientId: APP.clientId.toUpperCase() })).resolves.toEqual({ ok: true, audit: { clientId: APP.clientId, secretChanged: false } });
    await removeNotionAppSettings();
    expect((await getNotionAppStatus()).configured).toBe(false);
  });

  it("connects with OAuth only for the member and sign-in that started it, then saves the grant", async () => {
    await saveNotionAppSettings(APP);
    const started = await startNotionOAuth(actor(adminId), { organisationSlug: orgSlug, pageLink: pageLink() });
    if (!started.ok) throw new Error(started.error);
    const authorize = new URL(started.data!.authorizeUrl);
    expect(authorize.origin + authorize.pathname).toBe("https://api.notion.com/v1/oauth/authorize");
    expect(authorize.searchParams.get("redirect_uri")).toBe(`${process.env.NEXT_PUBLIC_BASE_URL!.trim().replace(/\/+$/, "")}/api/integrations/notion/callback`);
    const state = authorize.searchParams.get("state")!;
    const cookie = started.data!.stateCookie;
    expect(cookie).not.toContain(state);
    notion.share(OAUTH_TOKEN, parentPageId);
    const base = { userId: adminId, authenticatedAt: signedInAt, stateCookie: cookie, state, error: null };

    // Without the cookie, or with another state, nothing ties the request to an organisation.
    await expect(completeNotionOAuth({ ...base, stateCookie: undefined, code: notion.issueCode(OAUTH_TOKEN) })).resolves.toEqual({ path: "/dashboard" });
    await expect(completeNotionOAuth({ ...base, state: "x".repeat(43), code: notion.issueCode(OAUTH_TOKEN) })).resolves.toEqual({ path: "/dashboard" });
    // Another member, or the same member after signing in again, is refused.
    const connectPage = `/dashboard/${orgSlug}/settings/integrations/notion?error=`;
    await expect(completeNotionOAuth({ ...base, userId: ownerId, code: notion.issueCode(OAUTH_TOKEN) })).resolves.toEqual({ path: `${connectPage}signin` });
    await expect(completeNotionOAuth({ ...base, authenticatedAt: signedInAt + 1, code: notion.issueCode(OAUTH_TOKEN) })).resolves.toEqual({ path: `${connectPage}signin` });
    await expect(completeNotionOAuth({ ...base, code: null, error: "access_denied" })).resolves.toEqual({ path: `${connectPage}denied` });
    // A member who lost the admin role meanwhile is refused.
    await prisma.membership.update({ where: { userId_organisationId: { userId: adminId, organisationId: orgId } }, data: { role: MembershipRole.MEMBER } });
    await expect(completeNotionOAuth({ ...base, code: notion.issueCode(OAUTH_TOKEN) })).resolves.toEqual({ path: `${connectPage}permission` });
    await prisma.membership.update({ where: { userId_organisationId: { userId: adminId, organisationId: orgId } }, data: { role: MembershipRole.ADMIN } });
    expect(await prisma.integrationConnection.count({ where: { organisationId: orgId } })).toBe(0);

    await expect(completeNotionOAuth({ ...base, code: notion.issueCode(OAUTH_TOKEN) })).resolves.toEqual({ path: `/dashboard/${orgSlug}/settings/integrations?connected=notion` });
    const stored = await prisma.integrationConnection.findFirstOrThrow({ where: { organisationId: orgId } });
    expect(stored).toMatchObject({ provider: "NOTION", accountLabel: "Fictional Makers · Event registrations", scopes: ["Pages chosen in Notion"] });
    expect(decryptIntegrationCredentials(orgId, stored.credentialsEncrypted)).toEqual({ accessToken: OAUTH_TOKEN, extra: { mode: "oauth", parentPageId, workspaceId: "ws-1" } });

    // Disconnecting revokes the OAuth grant at Notion.
    await expect(disconnectIntegrationAction({ organisationSlug: orgSlug, connectionId: stored.id })).resolves.toEqual({ ok: true, data: { revoked: true } });
    expect(notion.revoked).toEqual([OAUTH_TOKEN]);
  });

  it("hands back a grant that cannot open the chosen page", async () => {
    await saveNotionAppSettings(APP);
    const started = await startNotionOAuth(actor(adminId), { organisationSlug: orgSlug, pageLink: pageLink() });
    if (!started.ok) throw new Error(started.error);
    const state = new URL(started.data!.authorizeUrl).searchParams.get("state")!;
    // The member picked another page in Notion's picker.
    const result = await completeNotionOAuth({ userId: adminId, authenticatedAt: signedInAt, stateCookie: started.data!.stateCookie, state, error: null, code: notion.issueCode(OAUTH_TOKEN) });
    expect(result.path).toBe(`/dashboard/${orgSlug}/settings/integrations/notion?error=page`);
    expect(notion.revoked).toEqual([OAUTH_TOKEN]);
    expect(await prisma.integrationConnection.count({ where: { organisationId: orgId } })).toBe(0);
  });

  it("syncs registrations into a database in the chosen page, updates pages in place and archives removed registrations", async () => {
    const ada = await register("Ada Lovelace", "Vegetarian");
    const grace = await register("Grace Hopper");
    const connectionId = await connectWithToken();
    as(adminId);
    const created = await createIntegrationSyncAction({ organisationSlug: orgSlug, connectionId, eventId, columns: ["name", "email", answerColumnKey(dietaryFieldId)], acknowledgeOutsideRetention: true });
    if (!created.ok) throw new Error(created.error);
    const syncId = created.data!.syncId;

    expect(await syncNow()).toMatchObject({ synced: 1, failed: 0, written: 2 });
    const sync = await prisma.integrationSync.findUniqueOrThrow({ where: { id: syncId } });
    expect(sync).toMatchObject({ targetLabel: "Notion meetup registrations", targetUrl: `https://www.notion.so/${sync.targetId}`, lastError: null });
    const database = notion.databases.get(sync.targetId!)!;
    expect(database.parentPageId).toBe(parentPageId);
    expect([...database.properties.values()].map((property) => [property.name, property.type])).toEqual([["Name", "title"], ["Email", "rich_text"], ["Dietary needs", "rich_text"]]);
    expect(notion.rowsOf(sync.targetId!)).toEqual(
      expect.arrayContaining([
        { Name: "Ada Lovelace", Email: `ada-lovelace-${suffix}@example.test`, "Dietary needs": "Vegetarian" },
        { Name: "Grace Hopper", Email: `grace-hopper-${suffix}@example.test`, "Dietary needs": "" },
      ]),
    );
    // No bearer link or token reaches Notion.
    expect(JSON.stringify(notion.requests)).not.toContain(ada.checkInToken);

    // An organiser's edit updates the same page.
    const pagesBefore = notion.pages.size;
    await expect(updateRsvpRegistrationForUser(adminId, { organisationSlug: orgSlug, eventId, rsvpId: ada.id, name: "Ada King", guestEmail: ada.guestEmail, answers: { dietary: "Vegan" } })).resolves.toEqual({ ok: true });
    await settle();
    await syncNow();
    expect(notion.pages.size).toBe(pagesBefore);
    expect(notion.rowsOf(sync.targetId!)).toContainEqual({ Name: "Ada King", Email: `ada-lovelace-${suffix}@example.test`, "Dietary needs": "Vegan" });

    // A cancelled registration's page is archived, not deleted.
    expect(await cancelRsvpForUser(null, { checkInToken: grace.checkInToken })).toMatchObject({ ok: true });
    await settle();
    expect(await syncNow()).toMatchObject({ deleted: 1 });
    expect(notion.rowsOf(sync.targetId!)).toHaveLength(1);
    expect(notion.archivedCount(sync.targetId!)).toBe(1);
    expect(await prisma.integrationSyncRow.count({ where: { syncId } })).toBe(1);

    // Properties the organiser adds in Notion, and what they type into them, are theirs.
    database.properties.set("org-status", { id: "org-status", name: "Status", type: "select" });
    database.properties.set("org-done", { id: "org-done", name: "Contacted", type: "checkbox" });
    database.properties.set("org-notes", { id: "org-notes", name: "Notes", type: "rich_text" });
    const adaPage = [...notion.pages.values()].find((page) => page.databaseId === sync.targetId && !page.archived)!;
    adaPage.properties = { ...adaPage.properties, Status: { select: { name: "Seated" } }, Contacted: { checkbox: true }, Notes: { rich_text: [{ type: "text", text: { content: "Call back" } }] } };
    const organiserValues = { Status: adaPage.properties.Status, Contacted: adaPage.properties.Contacted, Notes: adaPage.properties.Notes };

    // Removing a column rewrites the pages in place and drops only Yuyu's old property.
    await expect(updateIntegrationSyncColumnsAction({ organisationSlug: orgSlug, syncId, columns: ["name", "email"] })).resolves.toEqual({ ok: true });
    await syncNow();
    expect([...database.properties.values()].map((property) => property.name)).toEqual(["Name", "Email", "Status", "Contacted", "Notes"]);
    expect(notion.rowsOf(sync.targetId!)).toEqual([{ Name: "Ada King", Email: `ada-lovelace-${suffix}@example.test`, Status: "", Contacted: "", Notes: "Call back" }]);
    expect(adaPage.properties).toMatchObject(organiserValues);
    expect(notion.pages.size).toBe(pagesBefore);

    // Resync keeps them too.
    await expect(requestIntegrationResyncAction({ organisationSlug: orgSlug, syncId })).resolves.toEqual({ ok: true });
    await syncNow();
    expect([...database.properties.values()].map((property) => property.name)).toEqual(["Name", "Email", "Status", "Contacted", "Notes"]);
    expect(adaPage.properties).toMatchObject(organiserValues);
    const emailProperty = [...database.properties.values()].find((property) => property.name === "Email")!;
    expect((await prisma.integrationSync.findUniqueOrThrow({ where: { id: syncId } })).targetState).toBe(JSON.stringify({ notionProperties: [emailProperty.id] }));
  });

  it("stops a sync whose database was deleted, and Resync creates a new one", async () => {
    await register("Lynn Conway");
    const connectionId = await connectWithToken();
    as(adminId);
    const created = await createIntegrationSyncAction({ organisationSlug: orgSlug, connectionId, eventId, columns: ["name"], acknowledgeOutsideRetention: true });
    if (!created.ok) throw new Error(created.error);
    const syncId = created.data!.syncId;
    await syncNow();
    const first = (await prisma.integrationSync.findUniqueOrThrow({ where: { id: syncId } })).targetId!;
    notion.databases.get(first)!.archived = true;
    await register("Frances Allen");
    await syncNow();
    expect(await prisma.integrationSync.findUniqueOrThrow({ where: { id: syncId } })).toMatchObject({ status: "ERROR", lastError: expect.stringMatching(/Notion database was deleted/) });

    await expect(requestIntegrationResyncAction({ organisationSlug: orgSlug, syncId })).resolves.toEqual({ ok: true });
    await syncNow();
    const after = await prisma.integrationSync.findUniqueOrThrow({ where: { id: syncId } });
    expect(after.status).toBe("ACTIVE");
    expect(after.targetId).not.toBe(first);
    expect(notion.rowsOf(after.targetId!).map((row) => row.Name).sort()).toEqual(["Frances Allen", "Lynn Conway"]);
  });

  it("keeps the pages written before Notion slows down, backs the connection off and counts no failure", async () => {
    for (const name of ["Ada One", "Ada Two", "Ada Three", "Ada Four"]) await register(name);
    const connectionId = await connectWithToken();
    as(adminId);
    const created = await createIntegrationSyncAction({ organisationSlug: orgSlug, connectionId, eventId, columns: ["name"], acknowledgeOutsideRetention: true });
    if (!created.ok) throw new Error(created.error);
    const syncId = created.data!.syncId;
    // Notion answers 429 on the third page.
    notion.failRequestAfter("POST", "/v1/pages", 2, 429, "rate_limited", { "retry-after": "30" });
    const before = Date.now();
    expect(await syncNow()).toMatchObject({ written: 2 });
    const sync = await prisma.integrationSync.findUniqueOrThrow({ where: { id: syncId } });
    expect(sync).toMatchObject({ status: "ACTIVE", consecutiveFailures: 0, lastError: null, lockedAt: null });
    expect(sync.nextAttemptAt.getTime()).toBeGreaterThanOrEqual(before + 25_000);
    const connection = await prisma.integrationConnection.findUniqueOrThrow({ where: { id: connectionId } });
    expect(connection.status).toBe("ACTIVE");
    expect(connection.backoffUntil!.getTime()).toBeGreaterThanOrEqual(before + 25_000);
    expect(await prisma.integrationSyncRow.count({ where: { syncId, externalId: { not: null }, dirty: false } })).toBe(2);

    // After the wait, the rest is written once; nothing is created twice.
    await prisma.integrationConnection.update({ where: { id: connectionId }, data: { backoffUntil: null } });
    expect(await syncNow()).toMatchObject({ written: 2, failed: 0 });
    expect(notion.rowsOf(sync.targetId!).map((row) => row.Name).sort()).toEqual(["Ada Four", "Ada One", "Ada Three", "Ada Two"]);
  });

  it("hands the replaced OAuth grant back to Notion when connecting again", async () => {
    await saveNotionAppSettings(APP);
    notion.share(OAUTH_TOKEN, parentPageId);
    notion.share(SECOND_OAUTH_TOKEN, parentPageId);
    const connectWithOAuth = async (token: string, reconnectId?: string) => {
      const started = await startNotionOAuth(actor(adminId), { organisationSlug: orgSlug, ...(reconnectId ? { reconnectId } : { pageLink: pageLink() }) });
      if (!started.ok) throw new Error(started.error);
      const state = new URL(started.data!.authorizeUrl).searchParams.get("state")!;
      return completeNotionOAuth({ userId: adminId, authenticatedAt: signedInAt, stateCookie: started.data!.stateCookie, state, error: null, code: notion.issueCode(token) });
    };
    await expect(connectWithOAuth(OAUTH_TOKEN)).resolves.toEqual({ path: `/dashboard/${orgSlug}/settings/integrations?connected=notion` });
    const connectionId = (await prisma.integrationConnection.findFirstOrThrow({ where: { organisationId: orgId } })).id;
    expect(notion.revoked).toEqual([]);

    // Connect with Notion again: the new grant is saved, then the old one is revoked.
    await expect(connectWithOAuth(SECOND_OAUTH_TOKEN, connectionId)).resolves.toEqual({ path: `/dashboard/${orgSlug}/settings/integrations?connected=notion` });
    const stored = await prisma.integrationConnection.findUniqueOrThrow({ where: { id: connectionId } });
    expect(decryptIntegrationCredentials(orgId, stored.credentialsEncrypted).accessToken).toBe(SECOND_OAUTH_TOKEN);
    expect(notion.revoked).toEqual([OAUTH_TOKEN]);

    // Switching to an internal token revokes the OAuth grant it replaces; replacing an internal token revokes nothing.
    await expect(connectNotionWithToken(actor(adminId), { organisationSlug: orgSlug, token: TOKEN, reconnectId: connectionId })).resolves.toEqual({ ok: true, data: { connectionId } });
    expect(notion.revoked).toEqual([OAUTH_TOKEN, SECOND_OAUTH_TOKEN]);
    await expect(connectNotionWithToken(actor(adminId), { organisationSlug: orgSlug, token: TOKEN, reconnectId: connectionId })).resolves.toEqual({ ok: true, data: { connectionId } });
    expect(notion.revoked).toEqual([OAUTH_TOKEN, SECOND_OAUTH_TOKEN]);
    expect(await prisma.integrationConnection.count({ where: { organisationId: orgId } })).toBe(1);
  });

  it("asks for a new connection when Notion refuses the token, and backs off when it is busy", async () => {
    await register("Margaret Hamilton");
    const connectionId = await connectWithToken();
    as(adminId);
    const created = await createIntegrationSyncAction({ organisationSlug: orgSlug, connectionId, eventId, columns: ["name"], acknowledgeOutsideRetention: true });
    if (!created.ok) throw new Error(created.error);
    notion.failNextRequest(429, "rate_limited");
    await syncNow();
    expect((await prisma.integrationConnection.findUniqueOrThrow({ where: { id: connectionId } })).backoffUntil).not.toBeNull();
    await prisma.integrationConnection.update({ where: { id: connectionId }, data: { backoffUntil: null } });
    notion.failNextRequest(401, "unauthorized");
    await syncNow();
    expect(await prisma.integrationConnection.findUniqueOrThrow({ where: { id: connectionId } })).toMatchObject({ status: "NEEDS_RECONNECT" });
    // Disconnecting an internal token cannot revoke it; the screen says so.
    await expect(disconnectIntegrationAction({ organisationSlug: orgSlug, connectionId })).resolves.toEqual({ ok: true, data: { revoked: false } });
  });
});

function as(userId: string) {
  identity.id = userId;
  identity.signedInAt = Date.now();
}
