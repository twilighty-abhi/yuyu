import "server-only";

import { z } from "@/lib/zod";
import { prisma } from "@/lib/db";
import { INTEGRATION_NOT_FOUND, INTEGRATION_REAUTH_ERROR, requireIntegrationAdmin } from "@/lib/core/integrations";
import { saveIntegrationConnection } from "@/lib/integrations/connections";
import { decryptIntegrationCredentials, type IntegrationCredentials } from "@/lib/integrations/credentials";
import { NotionApiError, notionRequest } from "@/lib/integrations/notion/api";
import { parseNotionPageLink } from "@/lib/integrations/notion/ids";
import type { NotionConnectErrorCode } from "@/lib/integrations/notion/messages";
import { createNotionOAuthState, exchangeNotionCode, notionAuthorizeUrl, readNotionOAuthState, revokeNotionToken } from "@/lib/integrations/notion/oauth";
import { getNotionApp, notionRedirectUri } from "@/lib/integrations/notion/settings";
import type { ActionResult } from "@/app/actions/org";

/*
 * Connecting a Notion account (docs/INTEGRATIONS.md, "Notion"). Two ways:
 * - **Connect with Notion**: OAuth with the instance's Notion app. The member
 *   names a page first; the callback checks that the same member, from the
 *   same sign-in, came back with the state Yuyu issued, exchanges the code,
 *   and checks that the new token can open the page.
 * - **Internal integration token**: the owner creates an integration in
 *   Notion, shares the page with it and pastes its token; Yuyu checks the
 *   token and the page before saving.
 * Both need `integrations.manage` and a sign-in within the last 10 minutes,
 * and save only through `saveIntegrationConnection`. The token is never
 * returned, logged, audited or put in an error. **Connect again** over an
 * OAuth connection hands the replaced grant back to Notion once the new
 * sign-in is saved, since Disconnect can no longer reach it afterwards.
 */

const NOTION_CALL_TIMEOUT_MS = 10_000;
const PAGE_LINK_ERROR = "Paste the link of a Notion page (in Notion: Share → Copy link).";

export type NotionConnectActor = { userId: string | null; recentSignIn: boolean; authenticatedAt: number | null };

const organisationSlug = z.string().trim().min(1).max(128);
const pageLink = z.string().trim().max(2048).optional();
const reconnectId = z.string().trim().min(1).max(128).optional();
const startSchema = z.object({ organisationSlug, pageLink, reconnectId }).strict();
const tokenSchema = z
  .object({
    organisationSlug,
    pageLink,
    reconnectId,
    // Internal integration tokens ("ntn_…", formerly "secret_…"): letters, digits, "_" and "-".
    token: z.string().trim().min(20).max(500).regex(/^[A-Za-z0-9_-]+$/),
  })
  .strict();

type Page = { object?: unknown; archived?: unknown; in_trash?: unknown; properties?: unknown };
type BotUser = { name?: unknown; bot?: { workspace_name?: unknown } };

function cleanText(value: unknown, max = 100) {
  return typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max) : "";
}

function pageTitle(page: Page) {
  if (!page.properties || typeof page.properties !== "object") return "";
  for (const property of Object.values(page.properties as Record<string, unknown>)) {
    if (!property || typeof property !== "object" || (property as { type?: unknown }).type !== "title") continue;
    const parts = (property as { title?: unknown }).title;
    if (!Array.isArray(parts)) return "";
    return cleanText(parts.map((part) => (part && typeof part === "object" ? (part as { plain_text?: unknown }).plain_text ?? "" : "")).join(""));
  }
  return "";
}

function accountLabel(workspace: string, title: string) {
  return `${workspace || "Notion"} · ${title || "Untitled page"}`;
}

/** Whether the token can open the page, and its title. */
async function openPage(token: string, parentPageId: string): Promise<{ ok: true; title: string } | { ok: false; reason: "auth" | "page" | "unreachable" }> {
  try {
    const page = await notionRequest<Page>({ method: "GET", path: `/v1/pages/${parentPageId}`, auth: { bearer: token }, signal: AbortSignal.timeout(NOTION_CALL_TIMEOUT_MS) });
    if (page.archived === true || page.in_trash === true) return { ok: false, reason: "page" };
    return { ok: true, title: pageTitle(page) };
  } catch (error) {
    if (error instanceof NotionApiError && error.status === 401) return { ok: false, reason: "auth" };
    if (error instanceof NotionApiError && (error.status === 400 || error.status === 403 || error.status === 404)) return { ok: false, reason: "page" };
    return { ok: false, reason: "unreachable" };
  }
}

/** A Notion connection of this organisation, for Connect again. */
async function findNotionConnection(organisationId: string, connectionId: string) {
  return prisma.integrationConnection.findFirst({
    where: { id: connectionId, organisationId, provider: "NOTION" },
    select: { id: true, credentialsEncrypted: true },
  });
}

/**
 * The page new databases go in: the pasted link, or, when connecting again
 * without one, the page the connection already uses.
 */
async function resolveParentPage(organisationId: string, link: string | undefined, reconnect: { credentialsEncrypted: string } | null): Promise<{ ok: true; parentPageId: string } | { ok: false; error: string }> {
  if (link) {
    const parentPageId = parseNotionPageLink(link);
    return parentPageId ? { ok: true, parentPageId } : { ok: false, error: PAGE_LINK_ERROR };
  }
  if (reconnect) {
    try {
      const parentPageId = parseNotionPageLink(decryptIntegrationCredentials(organisationId, reconnect.credentialsEncrypted).extra?.parentPageId);
      if (parentPageId) return { ok: true, parentPageId };
    } catch {
      // Unreadable credentials: ask for the page again.
    }
  }
  return { ok: false, error: PAGE_LINK_ERROR };
}

/** The OAuth token a Connect again replaces, if the connection holds one (internal tokens are revoked in Notion). */
function replacedOAuthToken(organisationId: string, connection: { credentialsEncrypted: string } | null): string | null {
  if (!connection) return null;
  try {
    const credentials = decryptIntegrationCredentials(organisationId, connection.credentialsEncrypted);
    return credentials.extra?.mode === "oauth" ? credentials.accessToken : null;
  } catch {
    return null;
  }
}

/** Best effort: revoke the replaced OAuth grant at Notion after the new sign-in was saved. */
async function revokeReplacedGrant(previousToken: string | null, newToken: string) {
  if (!previousToken || previousToken === newToken) return;
  const app = await getNotionApp();
  if (!app) return;
  await revokeNotionToken({ token: previousToken, app, signal: AbortSignal.timeout(NOTION_CALL_TIMEOUT_MS) }).catch(() => {
    console.warn("[integrations] Notion did not confirm revoking a replaced grant");
  });
}

async function prepare(actor: NotionConnectActor, input: { organisationSlug: string; pageLink?: string; reconnectId?: string }) {
  const access = await requireIntegrationAdmin(actor.userId, input.organisationSlug);
  if (!access.ok) return access;
  if (!actor.recentSignIn) return { ok: false as const, error: INTEGRATION_REAUTH_ERROR, reauthRequired: true };
  const reconnect = input.reconnectId ? await findNotionConnection(access.organisation.id, input.reconnectId) : null;
  if (input.reconnectId && !reconnect) return { ok: false as const, error: INTEGRATION_NOT_FOUND };
  const parent = await resolveParentPage(access.organisation.id, input.pageLink, reconnect);
  if (!parent.ok) return { ok: false as const, error: parent.error };
  return { ok: true as const, access, parentPageId: parent.parentPageId, reconnectId: reconnect?.id ?? null, replacedToken: replacedOAuthToken(access.organisation.id, reconnect) };
}

/**
 * Start **Connect with Notion**: the authorize URL to send the member to and
 * the signed state cookie for the caller to set.
 */
export async function startNotionOAuth(actor: NotionConnectActor, input: unknown): Promise<ActionResult<{ authorizeUrl: string; stateCookie: string }>> {
  const parsed = startSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: PAGE_LINK_ERROR };
  const ready = await prepare(actor, parsed.data);
  if (!ready.ok) return ready;
  const [app, redirectUri] = [await getNotionApp(), notionRedirectUri()];
  if (!app || !redirectUri || typeof actor.authenticatedAt !== "number") return { ok: false, error: "Connect with Notion is not set up on this server. Use an internal integration token instead." };
  const state = createNotionOAuthState({
    userId: ready.access.userId,
    authenticatedAt: actor.authenticatedAt,
    organisationId: ready.access.organisation.id,
    parentPageId: ready.parentPageId,
    reconnectId: ready.reconnectId,
  });
  return { ok: true, data: { authorizeUrl: notionAuthorizeUrl(app.clientId, redirectUri, state.nonce), stateCookie: state.cookie } };
}

export type NotionCallbackInput = {
  userId: string | null;
  authenticatedAt: number | null;
  stateCookie: string | undefined;
  code: string | null;
  state: string | null;
  error: string | null;
};

/** Where the callback sends the member: the integrations page, or the connect page with an error code. */
export type NotionCallbackResult = { path: string };

function connectPage(slug: string, error: NotionConnectErrorCode, reconnectId: string | null) {
  const params = new URLSearchParams({ error });
  if (reconnectId) params.set("reconnect", reconnectId);
  return { path: `/dashboard/${encodeURIComponent(slug)}/settings/integrations/notion?${params.toString()}` };
}

export async function completeNotionOAuth(input: NotionCallbackInput): Promise<NotionCallbackResult> {
  const state = readNotionOAuthState(input.stateCookie, input.state);
  if (!state) {
    // No usable state: nothing ties this request to an organisation.
    return { path: "/dashboard" };
  }
  const organisation = await prisma.organisation.findUnique({ where: { id: state.organisationId }, select: { slug: true } });
  if (!organisation) return { path: "/dashboard" };
  const fail = (code: NotionConnectErrorCode) => connectPage(organisation.slug, code, state.reconnectId);
  // The same member, from the same sign-in (which was recent when connecting started).
  if (!input.userId || input.userId !== state.userId || input.authenticatedAt !== state.authenticatedAt) return fail("signin");
  const access = await requireIntegrationAdmin(input.userId, organisation.slug);
  if (!access.ok || access.organisation.id !== state.organisationId) return fail("permission");
  if (input.error) return fail("denied");
  const code = typeof input.code === "string" && input.code.length > 0 && input.code.length <= 1024 ? input.code : null;
  if (!code) return fail("exchange");
  const [app, redirectUri] = [await getNotionApp(), notionRedirectUri()];
  if (!app || !redirectUri) return fail("unavailable");

  let grant: Awaited<ReturnType<typeof exchangeNotionCode>>;
  try {
    grant = await exchangeNotionCode({ code, redirectUri, app, signal: AbortSignal.timeout(NOTION_CALL_TIMEOUT_MS) });
  } catch {
    console.warn("[integrations] Notion did not complete an OAuth code exchange");
    return fail("exchange");
  }
  const page = await openPage(grant.accessToken, state.parentPageId);
  if (!page.ok) {
    // Hand the unusable grant back rather than keep it.
    await revokeNotionToken({ token: grant.accessToken, app, signal: AbortSignal.timeout(NOTION_CALL_TIMEOUT_MS) }).catch(() => undefined);
    return fail(page.reason === "unreachable" ? "exchange" : "page");
  }
  const credentials: IntegrationCredentials = {
    accessToken: grant.accessToken,
    ...(grant.refreshToken ? { refreshToken: grant.refreshToken } : {}),
    ...(grant.expiresAt ? { expiresAt: grant.expiresAt } : {}),
    extra: { mode: "oauth", parentPageId: state.parentPageId, ...(grant.workspaceId ? { workspaceId: grant.workspaceId.slice(0, 128) } : {}) },
  };
  const replacedToken = state.reconnectId ? replacedOAuthToken(state.organisationId, await findNotionConnection(state.organisationId, state.reconnectId)) : null;
  const saved = await saveIntegrationConnection({
    organisationId: state.organisationId,
    provider: "NOTION",
    accountLabel: accountLabel(cleanText(grant.workspaceName), page.title),
    credentials,
    scopes: ["Pages chosen in Notion"],
    connectedByUserId: input.userId,
    ...(state.reconnectId ? { replaceConnectionId: state.reconnectId } : {}),
  });
  if (!saved.ok) {
    await revokeNotionToken({ token: grant.accessToken, app, signal: AbortSignal.timeout(NOTION_CALL_TIMEOUT_MS) }).catch(() => undefined);
    return fail(saved.error === "limit" ? "limit" : "reconnect");
  }
  await revokeReplacedGrant(replacedToken, grant.accessToken);
  return { path: `/dashboard/${encodeURIComponent(organisation.slug)}/settings/integrations?connected=notion` };
}

/** Connect with an internal integration token the owner pasted. */
export async function connectNotionWithToken(actor: NotionConnectActor, input: unknown): Promise<ActionResult<{ connectionId: string }>> {
  const parsed = tokenSchema.safeParse(input);
  if (!parsed.success) {
    const token = input && typeof input === "object" ? (input as { token?: unknown }).token : undefined;
    return { ok: false, error: typeof token === "string" && token.trim() ? "That doesn't look like a Notion integration token." : "Paste the integration's token." };
  }
  const ready = await prepare(actor, parsed.data);
  if (!ready.ok) return ready;

  let workspace = "";
  try {
    const me = await notionRequest<BotUser>({ method: "GET", path: "/v1/users/me", auth: { bearer: parsed.data.token }, signal: AbortSignal.timeout(NOTION_CALL_TIMEOUT_MS) });
    workspace = cleanText(me.bot?.workspace_name) || cleanText(me.name);
  } catch (error) {
    if (error instanceof NotionApiError && error.status === 401) return { ok: false, error: "Notion didn't accept this token. Copy the Internal Integration Secret again." };
    return { ok: false, error: "Notion could not be reached. Try again in a moment." };
  }
  const page = await openPage(parsed.data.token, ready.parentPageId);
  if (!page.ok) {
    if (page.reason === "unreachable") return { ok: false, error: "Notion could not be reached. Try again in a moment." };
    return { ok: false, error: "This integration can't open that page. In Notion, open the page, choose ••• → Connections and add the integration, then try again." };
  }
  const saved = await saveIntegrationConnection({
    organisationId: ready.access.organisation.id,
    provider: "NOTION",
    accountLabel: accountLabel(workspace, page.title),
    credentials: { accessToken: parsed.data.token, extra: { mode: "internal", parentPageId: ready.parentPageId } },
    scopes: ["Internal integration"],
    connectedByUserId: ready.access.userId,
    ...(ready.reconnectId ? { replaceConnectionId: ready.reconnectId } : {}),
  });
  if (!saved.ok) return { ok: false, error: saved.error === "limit" ? "Your organisation has connected as many accounts as it can. Disconnect one first." : INTEGRATION_NOT_FOUND };
  await revokeReplacedGrant(ready.replacedToken, parsed.data.token);
  return { ok: true, data: { connectionId: saved.connectionId } };
}
