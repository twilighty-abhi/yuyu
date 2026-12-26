"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useAuthSession } from "@/components/auth/useAuthSession";
import { DotLockup } from "@/components/brand/DotLockup";
import { DotMark } from "@/components/brand/DotMark";
import { AUTHOR_NAME, AUTHOR_URL, DEVELOPER_DOCS_URL, GITHUB_URL } from "@/lib/openSource";
import type { HostingCredit } from "@/lib/hostingCredit";
import { HostingCreditName, useHostingCredit } from "./HostingCredit";
import { useInstanceBranding } from "./InstanceBranding";
import { useSourceCodeUrl } from "./SourceCodeLink";
import { InstanceMark } from "./SiteHeader";


const publicLinks = [
  { label: "Discover", href: "/discover" },
  { label: "Features", href: "/features" },
  { label: "Self-host", href: "/#self-host" },
  { label: "About", href: "/about" },
  { label: "Help", href: "/help" },
  { label: "Privacy", href: "/privacy" },
  { label: "Terms", href: "/terms" },
  { label: "Your registrations", href: "/my-data" },
];

const linkClasses = "text-body-ui text-ink-secondary underline-offset-4 transition-colors hover:text-ink hover:underline";

const creditLinkClasses = "underline-offset-4 hover:text-ink hover:underline";

/** "Built by … · Hosted on …": the hosting credit is an instance setting and can be hidden. */
export function SiteFooterCredit({ credit, poweredBy = false }: { credit: HostingCredit; poweredBy?: boolean }) {
  return (
    <p className="border-t border-line pt-5 text-caption text-ink-muted">
      {poweredBy ? (
        <>
          {"Powered by "}
          <a href={GITHUB_URL} target="_blank" rel="noopener noreferrer" className={creditLinkClasses}>Yuyu</a>
          {" · "}
        </>
      ) : null}
      Built by{" "}
      <a href={AUTHOR_URL} target="_blank" rel="noopener noreferrer" className={creditLinkClasses}>{AUTHOR_NAME}</a>
      {credit.enabled ? (
        <>
          {" · Hosted on "}
          <HostingCreditName credit={credit} className={creditLinkClasses} />
        </>
      ) : null}
    </p>
  );
}

/** Yuyu site footer (Figma 121:1333). The "Hosted on" credit lives here, never in the top nav. */
export function SiteFooter() {
  const pathname = usePathname();
  const { status } = useAuthSession();
  const credit = useHostingCredit();
  const branding = useInstanceBranding();
  const sourceCodeUrl = useSourceCodeUrl();
  const links = status === "authenticated" ? [{ label: "Dashboard", href: "/dashboard" }, { label: "Account", href: "/account" }, ...publicLinks] : publicLinks;

  return (
    <footer className="mt-auto border-t border-line bg-canvas">
      <div className="mx-auto flex max-w-[1160px] flex-col gap-5 px-4 py-10 sm:px-6 xl:px-0">
        <div className="flex flex-col gap-6 md:flex-row md:items-start md:justify-between">
          <div className="flex flex-col gap-2.5">
            <Link href="/" className="inline-flex items-center self-start" aria-label={`${branding.name} home`}>
              {branding.custom ? <InstanceMark branding={branding} size="md" /> : <DotLockup size="md" label={null} />}
            </Link>
            <p className="text-body-ui text-ink-secondary">Free events, run by communities.</p>
          </div>
          <nav aria-label="Footer">
            <ul className="flex flex-wrap gap-x-6 gap-y-2">
              {links.map((link) => (
                <li key={link.href}>
                  <Link href={link.href} aria-current={pathname === link.href ? "page" : undefined} className={linkClasses}>
                    {link.label}
                  </Link>
                </li>
              ))}
              <li>
                {/* AGPL-3.0 section 13: every visitor is offered this instance's source code (SOURCE_CODE_URL). */}
                <a href={sourceCodeUrl} target="_blank" rel="noopener noreferrer" className={linkClasses}>Source code</a>
              </li>
              <li>
                <a href={DEVELOPER_DOCS_URL} target="_blank" rel="noopener noreferrer" className={linkClasses}>Developer docs</a>
              </li>
            </ul>
          </nav>
        </div>
        {/* With custom branding, the small "Powered by Yuyu" credit stays. */}
        <SiteFooterCredit credit={credit} poweredBy={branding.custom} />
      </div>
    </footer>
  );
}

/** Privacy · Terms · Source code · Hosted on …, for the compact event footer. */
export function EventFooterLinks({ credit, sourceCodeUrl = GITHUB_URL }: { credit: HostingCredit; sourceCodeUrl?: string }) {
  return (
    <p className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
      <Link href="/privacy" className="underline underline-offset-4 hover:text-ink">Privacy</Link>
      <span aria-hidden>·</span>
      <Link href="/terms" className="underline underline-offset-4 hover:text-ink">Terms</Link>
      <span aria-hidden>·</span>
      <a href={sourceCodeUrl} target="_blank" rel="noopener noreferrer" className="underline underline-offset-4 hover:text-ink">Source code</a>
      {credit.enabled ? (
        <>
          <span aria-hidden>·</span>
          <span>
            Hosted on{" "}
            <HostingCreditName credit={credit} className="underline underline-offset-4 hover:text-ink" />
          </span>
        </>
      ) : null}
    </p>
  );
}

/** "Free event, powered by Yuyu · Built by Abhiram", the left side of the compact event footer. */
export function EventFooterBrand() {
  return (
    <p className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
      <Link href="/" className="inline-flex items-center gap-2 hover:text-ink">
        <DotMark size={18} label={null} />
        <span>Free event, powered by Yuyu</span>
      </Link>
      <span aria-hidden>·</span>
      <span>
        Built by{" "}
        <a href={AUTHOR_URL} target="_blank" rel="noopener noreferrer" className="underline underline-offset-4 hover:text-ink">
          {AUTHOR_NAME}
        </a>
      </span>
    </p>
  );
}

/** Compact footer for event-facing pages: the organiser leads, Yuyu steps back. */
export function EventFooter() {
  const credit = useHostingCredit();
  const sourceCodeUrl = useSourceCodeUrl();
  return (
    <footer className="mt-auto border-t border-line bg-canvas">
      <div className="mx-auto flex max-w-[1160px] flex-col gap-3 px-4 py-6 text-sm text-ink-muted sm:flex-row sm:items-center sm:justify-between sm:px-6">
        <EventFooterBrand />
        <EventFooterLinks credit={credit} sourceCodeUrl={sourceCodeUrl} />
      </div>
    </footer>
  );
}

/** Credit under an embedded event (inside the organiser's iframe): opens Yuyu in a new tab. */
export function EmbedCredit() {
  return (
    <footer className="flex justify-center px-4 py-5">
      <a href="/" target="_blank" rel="noopener" className="inline-flex items-center gap-2 text-sm text-ink-muted hover:text-ink">
        <DotMark size={18} label={null} />
        <span>Free event, powered by Yuyu</span>
      </a>
    </footer>
  );
}
