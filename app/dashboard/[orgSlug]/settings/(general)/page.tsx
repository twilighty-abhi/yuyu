import Link from "next/link";
import { Bot, ExternalLink, KeyRound, Mail, Plug, ShieldCheck, Webhook } from "lucide-react";
import { prisma } from "@/lib/db";
import { canDeleteOrg, canManageIntegrations, canManageRetention, hasOrgPermission, requireOrgPermission } from "@/lib/permissions";
import { ORG_SETTINGS_PERMISSIONS } from "@/lib/permissionCatalogue";
import { EditOrgForm } from "@/components/org/EditOrgForm";
import { CopyOrganisationUrl } from "@/components/org/CopyOrganisationUrl";
import { DeleteOrganisationButton } from "@/components/dashboard/DeleteOrganisationButton";
import { OrgPageHeader } from "@/components/dashboard/org/OrgPageHeader";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/display";
import { cn } from "@/lib/cn";
import { countWebhookEndpoints } from "@/lib/webhooks/management";
import { countIntegrations } from "@/lib/integrations/queries";
import { RetentionPolicyForm } from "@/components/org/RetentionPolicyForm";
import { HelpLink } from "@/components/help/HelpLink";
import { loadInstanceRetention } from "@/lib/retention/settings";
import { OrganisationWalletSettings } from "@/components/org/OrganisationWalletSettings";
import { getWalletAvailability } from "@/lib/wallet/settings";
import { loadMcpSettings } from "@/lib/mcp/settings";

import type { Metadata } from "next";

type Props = { params: Promise<{ orgSlug: string }> };

export const metadata: Metadata = {
  title: "Settings",
  description: "Edit organisation details.",
};

const sectionCard = "rounded-2xl border border-line bg-canvas p-5 sm:p-6";

export default async function OrgSettingsPage({ params }: Props) {
  const { orgSlug } = await params;
  // Any settings permission opens the page; each section below checks its own.
  const { organisation, membership } = await requireOrgPermission(orgSlug, ORG_SETTINGS_PERMISSIONS);

  const org = await prisma.organisation.findUnique({
    where: { id: organisation.id },
    select: { name: true, description: true, logoUrl: true, slug: true, walletPassesEnabled: true, retentionGuestMonths: true, retentionAnswerMonths: true, retentionFeedbackTextMonths: true },
  });

  if (!org) {
    // requireOrgPermission guarantees the org exists; this is defensive.
    return <p className="text-body-ui text-ink-muted">Organisation not found.</p>;
  }

  const canEditProfile = hasOrgPermission(membership, "org.settings");
  const canManageApi = hasOrgPermission(membership, "api.manage");
  const canManageMcp = hasOrgPermission(membership, "mcp.manage");
  const canManageWebhooks = hasOrgPermission(membership, "webhooks.manage");
  const canDesignEmails = hasOrgPermission(membership, "emailTemplates.manage");
  const canManageRoles = hasOrgPermission(membership, "members.roles");
  const canManagePresets = hasOrgPermission(membership, "events.collaborators");
  // Integrations copy guests' details outside Yuyu: owners and admins only
  // (`integrations.manage` is never part of a custom role, docs/INTEGRATIONS.md).
  const canIntegrate = canManageIntegrations(membership);
  const canDelete = canDeleteOrg(membership);
  // Owner-only, tenant-scoped counts. "Active" means the client is enabled and
  // holds at least one credential that is neither revoked nor expired.
  const now = new Date();
  const [totalApiClients, activeApiClients] = canManageApi
    ? await Promise.all([
        prisma.apiClient.count({ where: { organisationId: organisation.id } }),
        prisma.apiClient.count({
          where: {
            organisationId: organisation.id,
            status: "ACTIVE",
            credentials: { some: { revokedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] } },
          },
        }),
      ])
    : [0, 0];
  const webhooks = canManageWebhooks ? await countWebhookEndpoints(organisation.id) : { total: 0, enabled: 0 };
  // AI assistants (docs/MCP.md): owner only, off unless the owner turned it on.
  const mcp = canManageMcp ? await loadMcpSettings(organisation.id) : null;
  const integrations = canIntegrate ? await countIntegrations(organisation.id) : { connections: 0, syncs: 0 };
  const designedEmails = canDesignEmails ? await prisma.organisationEmailTemplate.count({ where: { organisationId: organisation.id } }) : 0;
  const [activeRoles, presets] = canManageRoles || canManagePresets
    ? await Promise.all([
        canManageRoles ? prisma.organisationRole.count({ where: { organisationId: organisation.id, archivedAt: null } }) : 0,
        canManagePresets ? prisma.collaboratorPreset.count({ where: { organisationId: organisation.id } }) : 0,
      ])
    : [0, 0];
  // Wallet passes (docs/WALLET_PASSES.md): this organisation's own switch
  // (org.settings); buttons also need the instance's credentials, which only a
  // super admin manages.
  const walletAvailability = canEditProfile ? await getWalletAvailability() : { apple: false, google: false };
  // Owners change the retention policy (org.retention); whoever may edit the profile (org.settings) sees it read-only.
  const canEditRetention = canManageRetention(membership);
  const showRetention = canEditRetention || canEditProfile;
  const instanceRetention = showRetention ? await loadInstanceRetention() : null;

  return (
    <div className="flex flex-col gap-7">
      <OrgPageHeader
        organisation={{ name: org.name, slug: org.slug, logoUrl: org.logoUrl }}
        title="Settings"
        description={`What people see on your public page, and how ${org.name} connects to other tools.`}
      />

      <div className="flex min-w-0 flex-col gap-6">
        {canEditProfile ? (
          <EditOrgForm
            id="profile"
            organisationSlug={org.slug}
            initial={{
              name: org.name,
              description: org.description ?? "",
              logoUrl: org.logoUrl,
            }}
          />
        ) : null}

        <section id="public-page" aria-labelledby="public-page-title" className={cn(sectionCard, "flex flex-col gap-4 md:flex-row md:items-center")}>
          <div className="min-w-0 flex-1">
            <h2 id="public-page-title" className="text-h4 text-ink">Public page</h2>
            <p className="mt-0.5 text-body-ui text-ink-muted">One link that always lists what is coming up. The address can&apos;t be changed.</p>
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="max-w-full truncate rounded-full bg-muted px-3.5 py-2 font-mono text-sm text-ink-secondary">/{org.slug}</span>
            <CopyOrganisationUrl slug={org.slug} />
            <Link
              href={`/${org.slug}`}
              className="inline-flex min-h-9 items-center gap-1 px-2 text-sm font-semibold text-ink-secondary underline-offset-4 hover:text-ink hover:underline"
            >
              Open
              <ExternalLink aria-hidden className="size-3.5" />
            </Link>
          </div>
        </section>

        {canManageRoles || canManagePresets ? (
          <section id="roles" aria-labelledby="roles-title" className={cn(sectionCard, "flex flex-col gap-4 md:flex-row md:items-center")}>
            <div className="min-w-0 flex-1">
              <h2 id="roles-title" className="text-h4 text-ink">Roles and presets</h2>
              <p className="mt-0.5 text-body-ui text-ink-muted">
                {canManageRoles
                  ? "Give members exactly the permissions they need with custom roles, and save co-organiser presets."
                  : "Save sets of co-organiser permissions to pick when you invite someone to an event."}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <Chip tone={activeRoles + presets > 0 ? "success" : "neutral"}>
                {canManageRoles
                  ? activeRoles === 0 ? "No custom roles" : `${activeRoles} ${activeRoles === 1 ? "role" : "roles"}`
                  : presets === 0 ? "No presets" : `${presets} ${presets === 1 ? "preset" : "presets"}`}
              </Chip>
              <Button asChild variant="secondary">
                <Link href={`/dashboard/${org.slug}/settings/roles`}>
                  <ShieldCheck aria-hidden className="size-4" />
                  {canManageRoles ? "Manage roles" : "Manage presets"}
                </Link>
              </Button>
            </div>
          </section>
        ) : null}

        {canManageApi ? (
          <section id="api-access" aria-labelledby="api-access-title" className={cn(sectionCard, "flex flex-col gap-4 md:flex-row md:items-center")}>
            <div className="min-w-0 flex-1">
              <h2 id="api-access-title" className="text-h4 text-ink">API access</h2>
              <p className="mt-0.5 text-body-ui text-ink-muted">Let another system read your events with a scoped, rotatable key.</p>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <Chip tone={activeApiClients > 0 ? "success" : "neutral"}>
                {totalApiClients === 0
                  ? "No clients yet"
                  : activeApiClients === 0
                    ? "No active clients"
                    : `${activeApiClients} active ${activeApiClients === 1 ? "client" : "clients"}`}
              </Chip>
              <Button asChild variant="secondary">
                <Link href={`/dashboard/${org.slug}/settings/api`}>
                  <KeyRound aria-hidden className="size-4" />
                  Manage API access
                </Link>
              </Button>
            </div>
          </section>
        ) : null}

        {canManageMcp && mcp ? (
          <section id="ai-assistants" aria-labelledby="ai-assistants-title" className={cn(sectionCard, "flex flex-col gap-4 md:flex-row md:items-center")}>
            <div className="min-w-0 flex-1">
              <h2 id="ai-assistants-title" className="text-h4 text-ink">AI assistants (MCP)</h2>
              <p className="mt-0.5 text-body-ui text-ink-muted">Let AI assistants read your events and registrations through the Model Context Protocol, and make changes if you allow them.</p>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <Chip tone={mcp.enabled ? "success" : "neutral"}>
                {mcp.enabled ? `On, ${mcp.toolGroups.length} ${mcp.toolGroups.length === 1 ? "tool group" : "tool groups"}` : "Off"}
              </Chip>
              <Button asChild variant="secondary">
                <Link href={`/dashboard/${org.slug}/settings/mcp`}>
                  <Bot aria-hidden className="size-4" />
                  Manage AI assistants
                </Link>
              </Button>
            </div>
          </section>
        ) : null}

        {canManageWebhooks ? (
          <section id="webhooks" aria-labelledby="webhooks-title" className={cn(sectionCard, "flex flex-col gap-4 md:flex-row md:items-center")}>
            <div className="min-w-0 flex-1">
              <h2 id="webhooks-title" className="text-h4 text-ink">Webhooks</h2>
              <p className="mt-0.5 text-body-ui text-ink-muted">Send registrations, check-ins and other events to your own systems as they happen.</p>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <Chip tone={webhooks.enabled > 0 ? "success" : "neutral"}>
                {webhooks.total === 0
                  ? "No endpoints yet"
                  : webhooks.enabled === 0
                    ? "No active endpoints"
                    : `${webhooks.enabled} active ${webhooks.enabled === 1 ? "endpoint" : "endpoints"}`}
              </Chip>
              <Button asChild variant="secondary">
                <Link href={`/dashboard/${org.slug}/settings/webhooks`}>
                  <Webhook aria-hidden className="size-4" />
                  Manage webhooks
                </Link>
              </Button>
            </div>
          </section>
        ) : null}

        {canIntegrate ? (
          <section id="integrations" aria-labelledby="integrations-title" className={cn(sectionCard, "flex flex-col gap-4 md:flex-row md:items-center")}>
            <div className="min-w-0 flex-1">
              <h2 id="integrations-title" className="text-h4 text-ink">Integrations</h2>
              <p className="mt-0.5 text-body-ui text-ink-muted">Keep a Google Sheet or Notion database of an event&apos;s registrations up to date.</p>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <Chip tone={integrations.syncs > 0 ? "success" : "neutral"}>
                {integrations.connections === 0
                  ? "Nothing connected"
                  : integrations.syncs === 0
                    ? `${integrations.connections} connected, no syncs`
                    : `${integrations.syncs} ${integrations.syncs === 1 ? "sync" : "syncs"}`}
              </Chip>
              <Button asChild variant="secondary">
                <Link href={`/dashboard/${org.slug}/settings/integrations`}>
                  <Plug aria-hidden className="size-4" />
                  Manage integrations
                </Link>
              </Button>
            </div>
          </section>
        ) : null}

        {canDesignEmails ? (
          <section id="email-templates" aria-labelledby="email-templates-title" className={cn(sectionCard, "flex flex-col gap-4 md:flex-row md:items-center")}>
            <div className="min-w-0 flex-1">
              <h2 id="email-templates-title" className="text-h4 text-ink">Email templates</h2>
              <p className="mt-0.5 text-body-ui text-ink-muted">Design the emails Yuyu sends for you: tickets, waitlist and approval notices, invitations, team and hackathon emails.</p>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <Chip tone={designedEmails > 0 ? "success" : "neutral"}>
                {designedEmails === 0 ? "Yuyu's designs" : `${designedEmails} customised`}
              </Chip>
              <Button asChild variant="secondary">
                <Link href={`/dashboard/${org.slug}/settings/email-templates`}>
                  <Mail aria-hidden className="size-4" />
                  Design emails
                </Link>
              </Button>
            </div>
          </section>
        ) : null}

        {canEditProfile ? (
          <section id="wallet-passes" aria-labelledby="wallet-passes-title" className={cn(sectionCard, "flex flex-col gap-4")}>
            <div className="min-w-0">
              <h2 id="wallet-passes-title" className="text-h4 text-ink">Wallet passes</h2>
              <p className="mt-0.5 text-body-ui text-ink-muted">Let guests keep their ticket in Apple Wallet or Google Wallet. The pass shows the same QR code as the ticket.</p>
            </div>
            <OrganisationWalletSettings
              organisationSlug={org.slug}
              enabled={org.walletPassesEnabled}
              instanceReady={walletAvailability.apple || walletAvailability.google}
            />
          </section>
        ) : null}

        {showRetention && instanceRetention ? (
          <section id="retention" aria-labelledby="retention-title" className={cn(sectionCard, "flex flex-col gap-4")}>
            <div className="flex min-w-0 items-start justify-between gap-3">
              <div className="min-w-0">
                <h2 id="retention-title" className="text-h4 text-ink">Retention</h2>
                <p className="mt-0.5 text-body-ui text-ink-muted">Remove guests&apos; personal details a while after each event ends. Off unless you choose a period.</p>
              </div>
              <HelpLink article="organisations/data-retention" />
            </div>
            <RetentionPolicyForm
              organisationSlug={org.slug}
              initial={{ guestMonths: org.retentionGuestMonths, answerMonths: org.retentionAnswerMonths, feedbackTextMonths: org.retentionFeedbackTextMonths }}
              instanceMaxGuestMonths={instanceRetention.retentionMaxGuestMonths}
              canEdit={canEditRetention}
            />
          </section>
        ) : null}

        {canDelete ? (
          <section
            id="danger-zone"
            aria-labelledby="danger-zone-title"
            className={cn(sectionCard, "flex flex-col gap-4 border-[1.5px] border-danger-border md:flex-row md:items-center")}
          >
            <div className="min-w-0 flex-1">
              <h2 id="danger-zone-title" className="text-h4 text-danger-fg">Delete organisation</h2>
              <p className="mt-0.5 text-body-ui text-ink-secondary">
                Permanently removes {org.name} with all of its events, registrations and memberships. You&apos;ll be asked to type the name to confirm.
              </p>
            </div>
            <div className="shrink-0">
              <DeleteOrganisationButton organisationSlug={org.slug} organisationName={org.name} />
            </div>
          </section>
        ) : null}
      </div>
    </div>
  );
}
