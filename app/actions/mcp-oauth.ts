"use server";

import { revalidatePath } from "next/cache";
import { z } from "@/lib/zod";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { hasRecentAuthentication } from "@/lib/reauth";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { getRequestOrigin } from "@/lib/publicUrl";
import { mcpOAuthOrigin } from "@/lib/mcp/oauth/metadata";
import { approveMcpAuthorization, denyMcpAuthorization, type ConsentResult } from "@/lib/core/mcpOAuth";
import { revokeOrganisationMcpConnection, revokeOwnMcpConnection, type RevokeConnectionResult } from "@/lib/core/mcpConnections";

/*
 * Thin actions for MCP OAuth (docs/MCP.md): the consent screen at
 * /oauth/authorize, Account → Connected apps and the organisation's AI
 * assistants page. The cores in lib/core/mcpOAuth.ts and
 * lib/core/mcpConnections.ts check everything; these resolve the session,
 * the instance origin and the organisation, and rate limit.
 *
 * Consent answers with the URL to send the browser to instead of
 * redirecting: the page's `form-action 'self'` policy would block a form
 * redirect to the assistant's address, and a native app's custom scheme is
 * not a page Next can navigate to.
 */

const UNAVAILABLE = "Connecting assistants is not available on this site yet.";

async function oauthOrigin() {
  return mcpOAuthOrigin(await getRequestOrigin());
}

export async function approveMcpAuthorizationAction(input: unknown): Promise<ConsentResult> {
  const session = await auth();
  if (!session?.user?.id) return { ok: false, error: "You must be signed in.", reauthRequired: true };
  const origin = await oauthOrigin();
  if (!origin) return { ok: false, error: UNAVAILABLE };
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: "Too many attempts. Try again shortly." };
  const result = await approveMcpAuthorization({ userId: session.user.id, recentAuthentication: await hasRecentAuthentication(), origin }, input);
  if (result.ok) revalidatePath("/account/connected-apps");
  return result;
}

export async function denyMcpAuthorizationAction(input: unknown): Promise<ConsentResult> {
  const session = await auth();
  if (!session?.user?.id) return { ok: false, error: "You must be signed in." };
  const origin = await oauthOrigin();
  if (!origin) return { ok: false, error: UNAVAILABLE };
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: "Too many attempts. Try again shortly." };
  return denyMcpAuthorization(input, origin, session.user.id);
}

export async function revokeOwnMcpConnectionAction(grantId: unknown): Promise<RevokeConnectionResult> {
  const session = await auth();
  if (!session?.user?.id) return { ok: false, error: "You must be signed in." };
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: "Too many changes. Try again shortly." };
  const result = await revokeOwnMcpConnection(session.user.id, grantId);
  if (result.ok) revalidatePath("/account/connected-apps");
  return result;
}

const organisationRevokeSchema = z.object({
  organisationSlug: z.string().trim().min(1).max(120),
  grantId: z.string().trim().min(1).max(64),
}).strict();

export async function revokeOrganisationMcpConnectionAction(input: unknown): Promise<RevokeConnectionResult> {
  const parsed = organisationRevokeSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "That connection was not found, or it has already ended." };
  const session = await auth();
  if (!session?.user?.id) return { ok: false, error: "You must be signed in." };
  const organisation = await prisma.organisation.findUnique({ where: { slug: parsed.data.organisationSlug }, select: { id: true, slug: true } });
  if (!organisation) return { ok: false, error: "Organisation not found." };
  if (await isActionRateLimited("action", session.user.id)) return { ok: false, error: "Too many changes. Try again shortly." };
  const result = await revokeOrganisationMcpConnection({ organisationId: organisation.id, actorUserId: session.user.id }, parsed.data.grantId);
  if (result.ok) revalidatePath(`/dashboard/${organisation.slug}/settings/mcp`);
  return result;
}
