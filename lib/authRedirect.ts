const FALLBACK = "/dashboard";
const BASE = "https://auth.invalid";

/** A single leading slash, and nothing a browser reads as a host separator or strips before parsing. */
function isLocalPath(path: string) {
  return path.startsWith("/") && !path.startsWith("//") && !/[\\\u0000-\u001f\u007f]/.test(path);
}

/** Only application-local paths may be used after authentication. */
export function safeAuthRedirect(value: string | null | undefined) {
  const path = value?.trim();
  if (!path || !isLocalPath(path)) return FALLBACK;
  try {
    const url = new URL(path, BASE);
    if (url.origin !== BASE) return FALLBACK;
    // Dot segments are removed while parsing, so "/.//evil.example" becomes
    // the protocol-relative "//evil.example". Check the value that is returned,
    // not only the one that came in.
    const normalised = `${url.pathname}${url.search}${url.hash}`;
    return isLocalPath(normalised) && new URL(normalised, BASE).origin === BASE ? normalised : FALLBACK;
  } catch {
    return FALLBACK;
  }
}
