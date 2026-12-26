"use client";

import { usePathname } from "next/navigation";
import { NavTabs } from "@/components/ui/tabs";
import { accountTabsFor, isAccountTabActive } from "@/components/account/accountTabs";

export function AccountNavTabs({ speaking = false }: { speaking?: boolean }) {
  const pathname = usePathname();
  return (
    <NavTabs
      label="Account settings"
      items={accountTabsFor({ speaking }).map((tab) => ({ href: tab.href, label: tab.label, active: isAccountTabActive(pathname, tab.href) }))}
    />
  );
}
