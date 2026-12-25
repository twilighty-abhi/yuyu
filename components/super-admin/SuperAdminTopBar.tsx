"use client";

import { useRef } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { signOutAndClearDevice as signOut } from "@/lib/signOut.client";
import { ArrowLeft, LogOut, Moon, Sun, UserRound } from "lucide-react";
import { cn } from "@/lib/cn";
import { YuyuWordmark } from "@/components/chrome/SiteHeader";
import { useAppColorMode } from "@/components/providers";
import { Avatar } from "@/components/ui/display";
import { Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger } from "@/components/ui/menu";

const sections = [
  { label: "Overview", href: "/super-admin" },
  { label: "Activity", href: "/super-admin/activity" },
  { label: "Adoption", href: "/super-admin/adoption" },
  { label: "Monitoring", href: "/super-admin/monitoring" },
  { label: "Operations", href: "/super-admin/operations" },
  { label: "Email", href: "/super-admin/email" },
  { label: "Audit log", href: "/super-admin/audit" },
  { label: "Organisations", href: "/super-admin/orgs" },
  { label: "Events", href: "/super-admin/events" },
  { label: "Users", href: "/super-admin/users" },
  { label: "Deletions", href: "/super-admin/deletions" },
  { label: "Auth", href: "/super-admin/auth" },
  { label: "Security", href: "/super-admin/security" },
  { label: "Settings", href: "/super-admin/settings" },
  { label: "Invites", href: "/super-admin/invites" },
  { label: "Storage", href: "/super-admin/storage" },
] as const;

function activeSection(pathname: string): string | null {
  if (pathname === "/super-admin") return "/super-admin";
  return (
    sections
      .map((section) => section.href)
      .filter((href) => href !== "/super-admin")
      .find((href) => pathname === href || pathname.startsWith(`${href}/`)) ?? null
  );
}

export type SuperAdminUser = { name: string | null; email: string | null; image: string | null };

/** The person's menu: account settings, light/dark mode and sign out (same items as the app shell). */
function AccountMenu({ user }: { user: SuperAdminUser }) {
  const { mode, toggleColorMode } = useAppColorMode();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const name = user.name ?? user.email ?? "Account";
  return (
    <Menu>
      <MenuTrigger
        ref={triggerRef}
        aria-label={`Account menu for ${name}`}
        className="inline-flex shrink-0 rounded-full outline-offset-2 transition-opacity hover:opacity-85"
      >
        <Avatar name={user.name ?? user.email} src={user.image} size="sm" />
      </MenuTrigger>
      <MenuContent align="end" className="min-w-[232px] max-w-[min(20rem,calc(100vw-1rem))]">
        <MenuLabel><span className="block truncate" title={name}>{name}</span></MenuLabel>
        <MenuItem asChild icon={<UserRound />}>
          <Link href="/account">Account settings</Link>
        </MenuItem>
        <MenuItem
          icon={mode === "dark" ? <Sun /> : <Moon />}
          onSelect={() => {
            const rect = triggerRef.current?.getBoundingClientRect();
            toggleColorMode(rect ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 } : undefined);
          }}
        >
          {mode === "dark" ? "Light mode" : "Dark mode"}
        </MenuItem>
        <MenuSeparator />
        <MenuItem icon={<LogOut />} onSelect={() => void signOut({ callbackUrl: "/" })}>
          Sign out
        </MenuItem>
      </MenuContent>
    </Menu>
  );
}

/**
 * Light top bar for the instance-wide super-admin area (docs/DESIGN.md §4.13):
 * Yuyu lockup and "Super admin" label, a way back to the dashboard and the
 * account menu, then a row of section links that scrolls sideways on phones.
 */
export function SuperAdminTopBar({ user }: { user: SuperAdminUser }) {
  const pathname = usePathname() ?? "";
  const active = activeSection(pathname);
  return (
    <header className="sticky top-0 z-40 border-b border-line bg-canvas/95 backdrop-blur-md">
      <div className="mx-auto flex h-14 w-full max-w-[1200px] items-center gap-3 px-4 sm:px-6">
        <span className="flex shrink-0">
          <YuyuWordmark href="/super-admin" />
        </span>
        <span aria-hidden className="h-5 w-px shrink-0 bg-line" />
        <span className="min-w-0 truncate text-label text-ink">Super admin</span>
        <div className="ml-auto flex items-center gap-2 sm:gap-3">
          <Link
            href="/dashboard"
            className="inline-flex min-h-9 items-center gap-1.5 rounded-full px-2.5 text-sm font-medium text-ink-secondary transition-colors hover:bg-muted hover:text-ink"
          >
            <ArrowLeft aria-hidden className="size-4" />
            <span className="hidden sm:inline">Back to dashboard</span>
            <span className="sm:hidden">Dashboard</span>
          </Link>
          <AccountMenu user={user} />
        </div>
      </div>
      <nav aria-label="Super admin sections" className="mx-auto w-full max-w-[1200px] overflow-x-auto px-4 pb-2.5 sm:px-6">
        <ul className="flex w-max items-center gap-1">
          {sections.map((section) => {
            const isActive = section.href === active;
            return (
              <li key={section.href}>
                <Link
                  href={section.href}
                  aria-current={isActive ? "page" : undefined}
                  className={cn(
                    "inline-flex min-h-8 items-center whitespace-nowrap rounded-full px-3 text-sm text-ink-secondary transition-colors hover:bg-muted hover:text-ink",
                    isActive && "bg-muted font-semibold text-ink",
                  )}
                >
                  {section.label}
                </Link>
              </li>
            );
          })}
        </ul>
      </nav>
    </header>
  );
}
