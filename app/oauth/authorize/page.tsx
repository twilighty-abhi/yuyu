import type { Metadata } from "next";
import { connection } from "next/server";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { getRequestOrigin } from "@/lib/publicUrl";
import { hasRecentAuthentication } from "@/lib/reauth";
import { YuyuWordmark } from "@/components/chrome/SiteHeader";
import { McpConsentForm } from "@/components/mcp/McpConsentForm";
import { MCP_AUTHORIZE_PATH, mcpOAuthOrigin } from "@/lib/mcp/oauth/metadata";
import { authorizationErrorDisposition, redirectDestinationLabel } from "@/lib/mcp/oauth/redirectUris";
import { authorizationParamsFrom, checkAuthorizationRequest, loadConnectableOrganisations, memberHasLiveMcpGrant } from "@/lib/core/mcpOAuth";
import { MCP_TOOL_GROUP_DEFINITIONS, allowedMcpToolGroups } from "@/lib/mcp/tools";

export const metadata: Metadata = { title: "Connect an AI assistant", robots: { index: false, follow: false }, referrer: "no-referrer" };

/**
 * The MCP OAuth consent screen (docs/MCP.md, "Consent"). An unknown client
 * or an unregistered redirect URI is shown here and never sent anywhere.
 * Signed-out people sign in first and come back, before anything is sent
 * anywhere, so this page is never an open redirector for strangers (RFC 9700
 * section 4.11.2). Other request errors then go back to the assistant (RFC
 * 6749 section 4.1.2.1) only when the signed-in member has a working grant
 * for it (they connected it themselves); otherwise the error is shown here
 * with a link the member may follow (authorizationErrorDisposition). The
 * member then
 * picks one organisation where MCP is on and what the assistant may read;
 * the Server Action re-checks everything.
 */
export default async function AuthorizePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await connection();
  const search = await searchParams;
  const origin = mcpOAuthOrigin(await getRequestOrigin());
  if (!origin) return <Shell><Problem title="Not available" message="Connecting AI assistants is not available on this site yet." /></Shell>;

  const params = authorizationParamsFrom(search);
  const check = await checkAuthorizationRequest(params, origin);
  if (check.kind === "invalid") return <Shell><Problem title="This link can't be used" message={check.message} /></Shell>;
  const requestParams = params!;
  // Back to this exact request after signing in (lib/authRedirect.ts keeps it on this site).
  const here = `${MCP_AUTHORIZE_PATH}?${new URLSearchParams(requestParams).toString()}`;

  const session = await auth();
  // Signed-out visitors sign in before anything is sent to the client's address.
  if (!session?.user?.id) redirect(`/login?callbackUrl=${encodeURIComponent(here)}`);
  if (check.kind === "redirect") {
    const memberHasGrant = await memberHasLiveMcpGrant(check.clientRecordId, session.user.id);
    if (authorizationErrorDisposition({ signedIn: true, memberHasGrant }) === "redirect") redirect(check.redirectTo);
    return (
      <Shell>
        <Problem title="This link can't be used" message="The assistant sent a request Yuyu cannot accept. Nothing was shared. Start connecting again from your assistant.">
          <a href={check.redirectTo} rel="noopener noreferrer" className="text-body-ui text-ink underline underline-offset-2">Return to {check.destination}</a>
        </Problem>
      </Shell>
    );
  }
  const request = check.request;
  const userId = session.user.id;
  const [organisations, user, recentSignIn] = await Promise.all([
    loadConnectableOrganisations(userId),
    // Booleans and the address only; never the second-factor seed.
    prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { email: true, mfaEnabledAt: true } }),
    hasRecentAuthentication(),
  ]);
  return (
    <Shell>
      <McpConsentForm
        request={requestParams}
        clientName={request.client.clientName}
        clientHost={request.client.clientUri ? new URL(request.client.clientUri).host : null}
        destination={redirectDestinationLabel(request.redirectUri)}
        requestedScopes={request.scopes}
        organisations={organisations.map((organisation) => ({
          id: organisation.id,
          name: organisation.name,
          allowedScopes: organisation.allowedScopes,
          toolGroups: allowedMcpToolGroups(organisation.toolGroups).map((group) => MCP_TOOL_GROUP_DEFINITIONS[group].label),
        }))}
        mfaRequired={Boolean(user.mfaEnabledAt)}
        recentSignIn={recentSignIn}
        reauthHref={`/login?callbackUrl=${encodeURIComponent(here)}`}
        signedInAs={user.email}
      />
    </Shell>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-dvh flex-col bg-canvas px-4 py-5 sm:px-8 sm:py-6">
      <header>
        <YuyuWordmark />
      </header>
      <main id="main-content" tabIndex={-1} className="flex min-w-0 flex-1 items-start justify-center py-10 wrap-anywhere focus:outline-none sm:items-center">
        <div className="w-full max-w-[560px]">{children}</div>
      </main>
    </div>
  );
}

function Problem({ title, message, children }: { title: string; message: string; children?: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-2 rounded-2xl border border-line bg-canvas p-6 text-center shadow-raised sm:p-8">
      <h1 className="text-h1 text-ink">{title}</h1>
      <p className="text-body-ui text-ink-secondary">{message}</p>
      {children}
    </div>
  );
}
