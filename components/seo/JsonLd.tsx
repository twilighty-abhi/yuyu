import { headers } from "next/headers";
import { serializeJsonLd, type JsonLd as JsonLdData } from "@/lib/structuredData";

/**
 * Structured data for search engines (lib/structuredData.ts). A data block,
 * not a script that runs, but it still carries the request's CSP nonce from
 * proxy.ts so the policy never has to allow an inline script without one.
 * Pages render it only when the page may be indexed. Browsers hide a nonce
 * attribute from the DOM after parsing, so hydration is told not to compare it.
 */
export async function JsonLd({ data }: { data: JsonLdData | null }) {
  if (!data) return null;
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  return <script type="application/ld+json" nonce={nonce} suppressHydrationWarning dangerouslySetInnerHTML={{ __html: serializeJsonLd(data) }} />;
}
