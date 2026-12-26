import { readBoundedText } from "@/lib/boundedBody";
import { isSameOriginMutation } from "@/lib/sameOriginGuard";
import { checkRateLimitById, getClientIpFromHeaders } from "@/lib/rateLimit";
import { FORM_EVENT_MAX_BYTES, formEventBodySchema, groupFormEventBodySchema } from "@/lib/formAnalytics/normalize";
import { recordFormEvent, recordGroupFormEvent } from "@/lib/formAnalytics/record";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const noContent = () => new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });

/**
 * Only a same-origin `fetch` from this site's own pages: the browser marks it
 * `Sec-Fetch-Site: same-origin` and sends an `Origin` equal to the public base
 * URL (the same rule as `POST /api/visits` and `POST /api/client-errors`).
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
 * One step of a browser tab's use of a live event's registration form
 * (docs/FEATURES.md, "Registration form"), or of a published event group's
 * form (docs/EVENT_GROUPS.md, "Registration form"), sent by the browser
 * tracker. The body is the event id (`e`) or the group id (`g`), the step,
 * and at most a few question references (a question's key or a built-in
 * code), never an answer; no cookie is read or set. Group steps are counted
 * in the group's own tables, never its events'. The answer is always an
 * empty 204, whether the step was counted or not, so the endpoint reveals
 * nothing about an event, a group or their questions.
 * Requests that are not a same-origin browser fetch, larger than 1 KiB, rate
 * limited, malformed, from a crawler, or with Global Privacy Control / Do Not
 * Track are not counted.
 */
export async function POST(request: Request) {
  if (!isSameOriginMutation(request) || !fromOwnPage(request.headers)) return noContent();
  if (Number(request.headers.get("content-length") ?? 0) > FORM_EVENT_MAX_BYTES) return noContent();
  if (!(await checkRateLimitById("formEvent", `ip:${getClientIpFromHeaders(request.headers)}`))) return noContent();

  let body: unknown;
  try {
    const read = await readBoundedText(request, FORM_EVENT_MAX_BYTES);
    if (!("text" in read)) return noContent();
    body = JSON.parse(read.text);
  } catch {
    return noContent();
  }
  const parsed = formEventBodySchema.safeParse(body);
  if (parsed.success) {
    await recordFormEvent(parsed.data, request.headers);
    return noContent();
  }
  // Both shapes are strict, so a body with both `e` and `g` matches neither.
  const group = groupFormEventBodySchema.safeParse(body);
  if (group.success) await recordGroupFormEvent(group.data, request.headers);
  return noContent();
}
