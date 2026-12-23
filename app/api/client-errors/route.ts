import { z } from "@/lib/zod";
import { readBoundedText } from "@/lib/boundedBody";
import { isSameOriginMutation } from "@/lib/sameOriginGuard";
import { reportOpsAlert, sanitizeAlertPath } from "@/lib/opsAlerts";
import { checkRateLimitById, getClientIpFromHeaders } from "@/lib/rateLimit";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_BODY_BYTES = 4_096;

const reportSchema = z.object({
  boundary: z.enum(["route", "global", "panel"]),
  name: z.string().max(80).optional(),
  message: z.string().max(500).optional(),
  path: z.string().max(500).optional(),
});

const noContent = () => new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });

/**
 * Only a same-origin `fetch` from this site's own pages: the browser marks it
 * `Sec-Fetch-Site: same-origin` and sends an `Origin` equal to the public base
 * URL. Scripts outside a browser can forge both, but no other site can make a
 * visitor's browser send them; very old browsers without `Sec-Fetch-Site` lose
 * their crash reports, which are best effort.
 */
function fromOwnPage(headers: Headers) {
  if (headers.get("sec-fetch-site") !== "same-origin") return false;
  const origin = headers.get("origin");
  if (!origin) return false;
  const base = process.env.NEXT_PUBLIC_BASE_URL?.trim();
  if (!base) return true;
  try {
    return new URL(base).origin === origin;
  } catch {
    return false;
  }
}

/**
 * Browser crash reports from the app error boundaries, forwarded to the
 * operator alert webhook. The response is always an empty 204 so the endpoint
 * reveals nothing; reports are size-capped, same-origin, and rate limited per
 * IP, and the alert layer redacts, neutralises and de-duplicates them and
 * gives them their own small per-minute budget (lib/opsAlerts.ts).
 */
export async function POST(request: Request) {
  // The shared same-origin guard, and stricter: a browser's same-origin fetch
  // with an Origin header, never a header-less (scripted) request.
  if (!isSameOriginMutation(request) || !fromOwnPage(request.headers)) return noContent();
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return noContent();
  if (!(await checkRateLimitById("clientError", `ip:${getClientIpFromHeaders(request.headers)}`))) return noContent();

  let body: unknown;
  try {
    // Stops reading once the cap is passed, also without a Content-Length.
    const read = await readBoundedText(request, MAX_BODY_BYTES);
    if (!("text" in read)) return noContent();
    body = JSON.parse(read.text);
  } catch {
    return noContent();
  }
  const parsed = reportSchema.safeParse(body);
  if (!parsed.success) return noContent();

  const { boundary, name, message, path } = parsed.data;
  const error = Object.assign(new Error(message ?? ""), { name: /^[A-Za-z]{1,40}$/.test(name ?? "") ? name! : "Error" });
  error.stack = undefined;
  reportOpsAlert({
    level: "error",
    source: "browser",
    title: boundary === "global" ? "App crashed in the browser" : boundary === "panel" ? "Dashboard section crashed in the browser" : "Page crashed in the browser",
    error,
    context: { page: path ? sanitizeAlertPath(path) : undefined },
  });
  return noContent();
}
