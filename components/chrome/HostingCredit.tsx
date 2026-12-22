"use client";

import { createContext, useContext, type ReactNode } from "react";
import { resolveHostingCredit, type HostingCredit } from "@/lib/hostingCredit";

/**
 * The instance's "Hosted on" credit, read once on the server by the root
 * layout (lib/hostingCreditSettings.ts) and handed to the client footers as
 * plain data. Without a provider (tests, isolated renders) it is the default.
 */
const HostingCreditContext = createContext<HostingCredit>(resolveHostingCredit(null));

export function HostingCreditProvider({ value, children }: { value: HostingCredit; children: ReactNode }) {
  return <HostingCreditContext.Provider value={value}>{children}</HostingCreditContext.Provider>;
}

export function useHostingCredit() {
  return useContext(HostingCreditContext);
}

/** The provider's name, linked when it has a link (always a validated https URL). */
export function HostingCreditName({ credit, className }: { credit: Extract<HostingCredit, { enabled: true }>; className?: string }) {
  if (!credit.url) return <span>{credit.name}</span>;
  return (
    <a href={credit.url} target="_blank" rel="noopener noreferrer" className={className}>
      {credit.name}
    </a>
  );
}
