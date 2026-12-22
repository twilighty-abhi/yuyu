"use client";

import { createContext, useContext, type ReactNode } from "react";
import { DEFAULT_INSTANCE_BRANDING, type InstanceBranding } from "@/lib/instanceBranding";

/**
 * The instance name and logo, read once on the server by the root layout
 * (lib/instanceBrandingSettings.ts) and handed to the client chrome as plain
 * data. Without a provider (tests, isolated renders) it is Yuyu's own.
 */
const InstanceBrandingContext = createContext<InstanceBranding>(DEFAULT_INSTANCE_BRANDING);

export function InstanceBrandingProvider({ value, children }: { value: InstanceBranding; children: ReactNode }) {
  return <InstanceBrandingContext.Provider value={value}>{children}</InstanceBrandingContext.Provider>;
}

export function useInstanceBranding() {
  return useContext(InstanceBrandingContext);
}
