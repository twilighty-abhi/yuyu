/*
 * Bounded request-body reading for route handlers that accept JSON from
 * anyone (public forms, sign-in, the venue station). `request.json()` and
 * `request.text()` buffer and parse whatever arrives, so a multi-megabyte body
 * costs memory and CPU before any validation runs. These helpers refuse a
 * declared `Content-Length` above the limit without reading, and stop reading
 * a body without one (chunked transfer) as soon as it passes the limit.
 *
 * File uploads do not go through here: they are Server Actions with their own
 * `bodySizeLimit` (next.config.ts) and per-image checks.
 */

export type BoundedText = { text: string } | { tooLarge: true } | { unreadable: true };
export type BoundedJson = { value: unknown } | { tooLarge: true } | { invalid: true };

/** Read at most `maxBytes` of the body as UTF-8 text. An absent body is `""`. */
export async function readBoundedText(request: Request, maxBytes: number): Promise<BoundedText> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) return { tooLarge: true };
  if (!request.body) return { text: "" };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { tooLarge: true };
      }
      chunks.push(value);
    }
  } catch {
    return { unreadable: true };
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: new TextDecoder().decode(bytes) };
}

/** Read at most `maxBytes` and parse them as JSON. An empty or malformed body is `invalid`. */
export async function readBoundedJson(request: Request, maxBytes: number): Promise<BoundedJson> {
  const body = await readBoundedText(request, maxBytes);
  if ("tooLarge" in body) return body;
  if ("unreadable" in body) return { invalid: true };
  try {
    return { value: JSON.parse(body.text) as unknown };
  } catch {
    return { invalid: true };
  }
}
