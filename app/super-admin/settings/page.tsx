import { requireSuperAdminMfa } from "@/lib/permissions";
import { prisma } from "@/lib/db";
import { getEmailSettingsStatus, getGoogleSsoStatus, INSTANCE_SETTINGS_ID, resolveBackupPosture } from "@/lib/instanceSettings";
import { decryptInstanceConfigSecret } from "@/lib/instanceConfigSecrets";
import { mobileGoogleClientIds } from "@/lib/googleSignIn";
import { InstanceServiceSettingsForm, type InstanceServiceSettingsFallback } from "@/components/super-admin/InstanceServiceSettingsForm";
import { OpsWebhookSettingsForm } from "@/components/super-admin/OpsWebhookSettingsForm";
import { WalletSettingsForm } from "@/components/super-admin/WalletSettingsForm";
import { WebPushSettingsForm } from "@/components/super-admin/WebPushSettingsForm";
import { getWebPushStatus } from "@/lib/push/settings";
import { AppPushSettingsForm } from "@/components/super-admin/AppPushSettingsForm";
import { getAppPushStatus } from "@/lib/push/appSettings";
import { NotionAppSettingsForm } from "@/components/super-admin/NotionAppSettingsForm";
import { getNotionAppStatus, notionRedirectUri } from "@/lib/integrations/notion/settings";
import { getWalletSettingsStatus } from "@/lib/wallet/settings";
import { appleWebServiceUrl } from "@/lib/wallet/live";
import { HostingCreditSettingsForm } from "@/components/super-admin/HostingCreditSettingsForm";
import { PrivacySettingsForm } from "@/components/super-admin/PrivacySettingsForm";
import { PageAnalyticsControl } from "@/components/super-admin/PageAnalyticsControl";
import { GoogleSheetsSyncControl } from "@/components/super-admin/GoogleSheetsSyncControl";
import { googleSheetsRedirectUri } from "@/lib/integrations/google/config";
import { RetentionSettingsForm } from "@/components/super-admin/RetentionSettingsForm";
import { InstanceBrandingSettingsForm } from "@/components/super-admin/InstanceBrandingSettingsForm";
import { instanceLogoFromKey } from "@/lib/instanceBranding";
import Link from "next/link";
import { ChevronRight } from "lucide-react";
import { Card, PageHeader } from "@/components/ui/display";
import { HelpLink } from "@/components/help/HelpLink";
import { DEFAULT_EMAIL_SEND_RATE_PER_MINUTE, MAX_EMAIL_SEND_RATE_PER_MINUTE, resolveEmailSendRate } from "@/lib/email/sendRate";

/** Only the host of the write-only webhook URL is shown; its path is the credential. */
function webhookHost(encrypted: string | null | undefined) {
  if (!encrypted) return null;
  try {
    return new URL(decryptInstanceConfigSecret(encrypted, "opsWebhookUrl")).host;
  } catch {
    return "a saved webhook (unreadable; enter it again)";
  }
}

/** `datetime-local` value in UTC; the form labels and submits it as UTC. */
function utcInputValue(value: Date | null | undefined) {
  return value ? value.toISOString().slice(0, 16) : "";
}

export default async function SuperAdminSettingsPage() {
  // Layout checks don't re-run on client navigation, so every page checks too.
  await requireSuperAdminMfa();
  const [settings, email, google, wallet, notionApp, webPush, appPush] = await Promise.all([
    prisma.instanceSetting.findUnique({ where: { id: INSTANCE_SETTINGS_ID } }),
    getEmailSettingsStatus(),
    getGoogleSsoStatus(),
    getWalletSettingsStatus(),
    getNotionAppStatus(),
    getWebPushStatus(),
    getAppPushStatus(),
  ]);
  const backup = resolveBackupPosture(settings);
  const sendRate = resolveEmailSendRate(settings?.emailSendRatePerMinute);
  // The mobile exchange fails closed without the apps' OAuth client ids, which only the environment can supply.
  const mobileGoogleNote = google.source !== "none" && mobileGoogleClientIds().length === 0
    ? " Google sign-in in the Yuyu mobile apps is off until GOOGLE_MOBILE_CLIENT_IDS is set in the environment."
    : "";

  // The form holds saved values only; environment fallbacks are shown as
  // placeholders and notes so saving never copies them into the database.
  const fallback: InstanceServiceSettingsFallback = {
    smtpNote: email.source === "database"
      ? "Using the SMTP settings saved here; SMTP_* environment values are ignored. Clear both Service and Host to fall back to the environment."
      : email.source === "environment"
        ? `Not saved here. Email currently uses the environment configuration (${email.service ? `service ${email.service}` : `host ${email.host}:${email.port}`}${email.secure ? ", implicit TLS" : ""}, ${email.user ? "username set" : "no username"}, ${email.hasPassword ? "password set" : "no password"}). Saving a service or host here replaces it entirely.`
        : "Email delivery is not configured. Enter a service or a host.",
    emailFromNote: email.fromSource === "database" ? undefined
      : email.fromSource === "environment" ? `Not saved here; using EMAIL_FROM from the environment: ${email.from}`
        : `Not saved here; using the default: ${email.from}`,
    sendRateNote: `${sendRate.source === "database" ? "Saved here." : sendRate.source === "environment" ? `Not saved here; using EMAIL_SEND_RATE_PER_MINUTE from the environment: ${sendRate.perMinute} a minute.` : `Not saved here; using the default: ${DEFAULT_EMAIL_SEND_RATE_PER_MINUTE} a minute.`} The total for all replicas, 1 to ${MAX_EMAIL_SEND_RATE_PER_MINUTE}. Raise it only as far as your email provider allows; each pass logs in to SMTP once.`,
    googleNote: (google.source === "database"
      ? google.hasSecret ? "Using the Google client saved here; environment values are ignored. Clear the client ID to turn Google sign-in off or fall back to the environment."
        : "The saved client ID has no secret, so Google sign-in is off until you enter one."
      : google.source === "environment"
        ? `Not saved here. Google sign-in uses the environment client ${google.clientId}${google.hasSecret ? "" : " (secret missing, so sign-in is off)"}. Saving a client ID here replaces it.`
        : "Google sign-in is off.") + mobileGoogleNote,
    backupNote: backup.source === "environment"
      ? "Not saved here; Operations shows the BACKUP_* environment values (shown as placeholders). Saving any backup value here replaces them."
      : undefined,
    smtpPasswordUnreadable: email.source === "database" && email.passwordUnreadable,
    googleSecretUnreadable: google.secretUnreadable,
    placeholders: {
      emailFrom: email.fromSource === "database" ? undefined : email.from,
      emailSendRatePerMinute: sendRate.source === "database" ? undefined : String(sendRate.perMinute),
      ...(email.source === "environment" ? {
        smtpService: email.service, smtpHost: email.host,
        smtpPort: email.service ? undefined : String(email.port), smtpUser: email.user,
      } : {}),
      ...(google.source === "environment" ? { googleClientId: google.clientId } : {}),
      ...(backup.source === "environment" ? {
        backupProvider: backup.provider,
        backupRetentionDays: backup.retentionDays ? String(backup.retentionDays) : undefined,
      } : {}),
    },
  };

  return (
    <div className="flex flex-col gap-6">
      <PageHeader title="Instance settings" description="Configure branding and the home page, email delivery, Google sign-in, Google Sheets sync, backup status, wallet passes, the Notion app, push notifications, operational alerts, the public hosting credit, retention, the privacy page and the legal pages for this instance. Secrets are encrypted and never displayed." actions={<HelpLink article="instance/settings" />} />
      {/* Saved values only; blank fields keep Yuyu's own branding (lib/instanceBranding.ts). */}
      <InstanceBrandingSettingsForm
        initial={{ name: settings?.instanceName ?? "", homePath: settings?.instanceHomePath ?? "" }}
        logoSrc={instanceLogoFromKey(settings?.instanceLogoKey)?.src ?? null}
      />
      <InstanceServiceSettingsForm
        fallback={fallback}
        initial={{
          emailFrom: settings?.emailFrom ?? "",
          smtpService: settings?.smtpService ?? "",
          smtpHost: settings?.smtpHost ?? "",
          smtpPort: settings?.smtpPort ? String(settings.smtpPort) : "",
          smtpSecure: settings?.smtpSecure ?? false,
          smtpUser: settings?.smtpUser ?? "",
          smtpAllowUnauthenticated: settings?.smtpAllowUnauthenticated ?? false,
          emailSendRatePerMinute: settings?.emailSendRatePerMinute ? String(settings.emailSendRatePerMinute) : "",
          googleClientId: settings?.googleClientId ?? "",
          backupProvider: settings?.backupProvider ?? "",
          backupLastSuccessAt: utcInputValue(settings?.backupLastSuccessAt),
          backupRetentionDays: settings?.backupRetentionDays ? String(settings.backupRetentionDays) : "",
          hasSmtpPassword: Boolean(settings?.smtpPasswordEncrypted),
          hasGoogleClientSecret: Boolean(settings?.googleClientSecretEncrypted),
        }}
      />
      {/* Off by default (docs/INTEGRATIONS.md, "Google Sheets"); uses the Google client above. */}
      <GoogleSheetsSyncControl
        initial={{
          enabled: settings?.googleSheetsSyncEnabled ?? false,
          googleClientConfigured: Boolean(google.clientId && google.hasSecret && !google.secretUnreadable),
          redirectUri: googleSheetsRedirectUri(),
        }}
      />
      {/* Write-only: identifiers and the certificate expiry only (lib/wallet/settings.ts). */}
      <WalletSettingsForm initial={{ liveUpdates: wallet.liveUpdates, appleWebServiceReady: appleWebServiceUrl() !== null, apple: { ...wallet.apple, expiresAt: wallet.apple.expiresAt?.toISOString() ?? null }, google: wallet.google }} />
      {/* Write-only: the client ID only (lib/integrations/notion/settings.ts). */}
      <NotionAppSettingsForm initial={{ ...notionApp, redirectUri: notionRedirectUri() }} />
      {/* The public key only; the private key never leaves the server (lib/push/settings.ts). */}
      <WebPushSettingsForm initial={{ enabled: webPush.enabled, publicKey: webPush.publicKey, keyUnreadable: webPush.keyUnreadable, subject: webPush.subject ?? "", defaultSubject: webPush.defaultSubject }} />
      {/* Identifiers only; the FCM service account and the APNs key never leave the server (lib/push/appSettings.ts). */}
      <AppPushSettingsForm initial={appPush} />
      <OpsWebhookSettingsForm initial={{ enabled: settings?.opsWebhookEnabled ?? false, includeWarnings: settings?.opsWebhookIncludeWarnings ?? true, configuredHost: webhookHost(settings?.opsWebhookUrlEncrypted) }} />
      {/* Saved values only; blank fields mean the built-in default (lib/hostingCredit.ts). */}
      <HostingCreditSettingsForm
        initial={{
          enabled: settings?.hostingCreditEnabled ?? true,
          name: settings?.hostingCreditName ?? "",
          url: settings?.hostingCreditUrl ?? "",
          description: settings?.hostingCreditDescription ?? "",
          showLogo: settings?.hostingCreditShowLogo ?? true,
        }}
      />
      <PageAnalyticsControl initialEnabled={settings?.pageAnalyticsEnabled ?? true} />
      {/* Both off by default (docs/RETENTION.md). */}
      <RetentionSettingsForm initial={{ retentionMaxGuestMonths: settings?.retentionMaxGuestMonths ?? null, auditLogRetentionMonths: settings?.auditLogRetentionMonths ?? null }} />
      {/* Saved values only; blank fields keep the built-in policy (lib/privacyPolicy.ts). */}
      <PrivacySettingsForm
        initial={{
          operatorName: settings?.privacyOperatorName ?? "",
          contactEmail: settings?.privacyContactEmail ?? "",
          childrenEnabled: settings?.privacyChildrenEnabled ?? false,
          childrenText: settings?.privacyChildrenText ?? "",
        }}
        customPolicySaved={Boolean(settings?.privacyPolicyBody)}
      />
      <Card padding="none" className="rounded-2xl">
        <Link href="/super-admin/settings/legal" className="flex items-center justify-between gap-4 px-5 py-5 rounded-2xl transition-colors hover:bg-muted">
          <span className="flex min-w-0 flex-col gap-1">
            <span className="text-label text-ink">Legal pages</span>
            <span className="text-caption text-ink-muted">
              Edit the full text of the privacy policy and the terms of use. {settings?.privacyPolicyBody || settings?.termsBody
                ? `Your own text is saved for ${[settings.privacyPolicyBody ? "the privacy policy" : null, settings.termsBody ? "the terms of use" : null].filter(Boolean).join(" and ")}.`
                : "Both show the built-in text."}
            </span>
          </span>
          <ChevronRight aria-hidden className="size-5 shrink-0 text-ink-muted" />
        </Link>
      </Card>
    </div>
  );
}
