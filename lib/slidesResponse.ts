/*
 * Responses for speaker slides downloads (docs/SPEAKER_PORTAL.md). A file is
 * always an attachment with a sandbox CSP and no sniffing, so even a file
 * that is not really a PDF is never rendered as a page of the site; every
 * refusal is the same empty 404.
 */

export const SLIDES_NOT_FOUND_HEADERS = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } as const;

/** RFC 6266 filename: an ASCII fallback plus the UTF-8 name. The name is already reduced to safe characters. */
export function slidesContentDisposition(fileName: string) {
  const ascii = fileName.replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

export function slidesNotFound() {
  return new Response(null, { status: 404, headers: SLIDES_NOT_FOUND_HEADERS });
}

export function slidesAttachment(file: { body: Uint8Array; fileName: string }, cache: "private" | "public") {
  // Hand the bytes over as they are when they fill their own buffer (no copy
  // of a file that may be 25 MB); a view into a larger buffer is copied.
  const { body } = file;
  const bytes = body.byteOffset === 0 && body.byteLength === body.buffer.byteLength && body.buffer instanceof ArrayBuffer ? body.buffer : Uint8Array.from(body).buffer;
  return new Response(bytes, {
    headers: {
      // Stored only after its bytes were checked as a PDF (lib/speakerPortal.ts `looksLikePdf`).
      "Content-Type": "application/pdf",
      "Content-Disposition": slidesContentDisposition(file.fileName),
      "Content-Security-Policy": "sandbox; default-src 'none'",
      "Cross-Origin-Resource-Policy": "same-origin",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      // Public slides may change or be hidden at any time, so nothing keeps a copy.
      "Cache-Control": cache === "private" ? "private, no-store" : "no-store",
    },
  });
}
