import type { Metadata } from "next";
import "@fontsource-variable/bricolage-grotesque/opsz.css";
import "@fontsource-variable/figtree/wght.css";
import "@fontsource/jetbrains-mono/400.css";
import "@fontsource/jetbrains-mono/500.css";
import "./globals.css";
import { Providers } from "@/components/providers";
import { ChromeSwitch } from "@/components/chrome/ChromeSwitch";
import { HostingCreditProvider } from "@/components/chrome/HostingCredit";
import { getHostingCredit } from "@/lib/hostingCreditSettings";
import { InstanceBrandingProvider } from "@/components/chrome/InstanceBranding";
import { getInstanceBranding } from "@/lib/instanceBrandingSettings";
import { SourceCodeUrlProvider } from "@/components/chrome/SourceCodeLink";
import { resolveSourceCodeUrl } from "@/lib/openSource";
import { connection } from "next/server";
import { cookies } from "next/headers";
import { COLOR_MODE_COOKIE, isColorMode } from "@/lib/colorMode";

const DEFAULT_METADATA: Metadata = {
  title: {
    default: "Yuyu — Events",
    template: "%s · Yuyu",
  },
  description: "Create organisations, publish events, and collect RSVPs.",
  // The installed app's name on every platform (Android reads the manifest; iOS reads these).
  applicationName: "Yuyu",
  appleWebApp: { capable: true, title: "Yuyu", statusBarStyle: "default" },
  metadataBase: new URL(process.env.NEXT_PUBLIC_BASE_URL || "http://localhost:3000"),
  // Default social card for Yuyu's own pages; event pages set their own image.
  openGraph: { siteName: "Yuyu", images: [{ url: "/brand/og-default.png", width: 1200, height: 630, alt: "Yuyu" }] },
  twitter: { card: "summary_large_image", images: ["/brand/og-default.png"] },
};

/**
 * With an instance name saved (Super admin → Settings), titles and the site
 * name use it, and Yuyu's own default share card is left out. With nothing
 * saved, the metadata is exactly Yuyu's.
 */
export async function generateMetadata(): Promise<Metadata> {
  const branding = await getInstanceBranding();
  if (!branding.customName) return DEFAULT_METADATA;
  return {
    ...DEFAULT_METADATA,
    title: { default: branding.name, template: `%s · ${branding.name}` },
    applicationName: branding.name,
    appleWebApp: { capable: true, title: branding.name, statusBarStyle: "default" },
    openGraph: { siteName: branding.name },
    twitter: { card: "summary" },
  };
}

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  // A per-request CSP nonce is injected by proxy.ts. Waiting for the incoming
  // request lets Next.js attach that nonce to every framework script.
  await connection();
  const savedColorMode = (await cookies()).get(COLOR_MODE_COOKIE)?.value;
  // No saved choice: omit the attribute so the tokens follow the operating system.
  const initialColorMode = isColorMode(savedColorMode) ? savedColorMode : null;
  // The footers' "Hosted on" credit (Super admin → Settings); cached and never throws.
  const hostingCredit = await getHostingCredit();
  // Instance name and logo for the header and footers; cached and never throws.
  const branding = await getInstanceBranding();
  // The footers' "Source code" link (AGPL-3.0 section 13): a runtime variable, read per request.
  const sourceCodeUrl = resolveSourceCodeUrl(process.env.SOURCE_CODE_URL);

  return (
    <html lang="en" data-color-mode={initialColorMode ?? undefined} suppressHydrationWarning>
      <body className="flex min-h-dvh flex-col">
          <Providers initialColorMode={initialColorMode}>
            <HostingCreditProvider value={hostingCredit}>
              <InstanceBrandingProvider value={branding}>
                <SourceCodeUrlProvider value={sourceCodeUrl}>
                  <ChromeSwitch>{children}</ChromeSwitch>
                </SourceCodeUrlProvider>
              </InstanceBrandingProvider>
            </HostingCreditProvider>
          </Providers>
      </body>
    </html>
  );
}
