"use client";

import { createContext, useContext, type ReactNode } from "react";
import { GITHUB_URL } from "@/lib/openSource";

/**
 * Where this instance's source code is published (`SOURCE_CODE_URL`, see
 * lib/openSource.ts), read on the server by the root layout and handed to the
 * client footers and account menu. Without a provider it is the official
 * repository.
 */
const SourceCodeUrlContext = createContext<string>(GITHUB_URL);

export function SourceCodeUrlProvider({ value, children }: { value: string; children?: ReactNode }) {
  return <SourceCodeUrlContext.Provider value={value}>{children}</SourceCodeUrlContext.Provider>;
}

export function useSourceCodeUrl() {
  return useContext(SourceCodeUrlContext);
}
