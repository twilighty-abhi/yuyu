import { notFound } from "next/navigation";
import QRCode from "qrcode";
import sharp from "sharp";
import { prisma } from "@/lib/db";
import { HeavyImageBusyError, readRenderCache, renderCacheKey, withHeavyImageSlot, writeRenderCache } from "@/lib/imageWork";
import { checkRateLimitById, getClientIpFromHeaders } from "@/lib/rateLimit";
import { safeTimeZone } from "@/lib/timeZone";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const esc = (s: string) => s.replace(/[<>&'"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" })[c] ?? c);
/** Ticket images are about 100 KB: keep the recent ones per process. */
const TICKET_CACHE = { maxEntries: 64, maxBytes: 16 * 1024 * 1024, ttlMs: 30 * 60_000 };
const file = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 72) || "event";

const retryLater = (message: string, status: 429 | 503) => new Response(message, { status, headers: { "Cache-Control": "no-store", "Retry-After": "60", "X-Content-Type-Options": "nosniff" } });

export async function GET(request: Request, context: RouteContext<"/api/ticket/[token]/download">) {
  const { token } = await context.params;
  const safeToken = token.trim();
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(safeToken)) notFound();
  const rsvp = await prisma.rSVP.findUnique({
    where: { checkInToken: safeToken },
    include: {
      user: { select: { name: true } },
      event: { select: { title: true, startDateTime: true, timezone: true, location: true, organisation: { select: { name: true } } } },
      eventInstance: { select: { startDateTime: true, series: { select: { title: true, timezone: true, organisation: { select: { name: true } } } } } },
    },
  });
  if (!rsvp || rsvp.status !== "CONFIRMED") notFound();
  const event = rsvp.event;
  const instance = rsvp.eventInstance;
  if (!event && !instance) notFound();
  const title = event?.title ?? instance!.series.title;
  const org = event?.organisation.name ?? instance!.series.organisation.name;
  const timeZone = safeTimeZone(event?.timezone ?? instance!.series.timezone);
  const start = event?.startDateTime ?? instance!.startDateTime;
  const when = start.toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone, timeZoneName: "short" });
  const attendee = rsvp.user?.name?.trim() || rsvp.guestName?.trim() || rsvp.guestEmail?.split("@")[0] || "Guest";
  // The QR holds the check-in code, never the ticket token in the URL: a
  // shared or photographed image must not carry the link that opens the ticket.
  const qrValue = rsvp.scanCode;
  // Everything drawn on the ticket is in the key (hashed, never stored as is).
  const key = renderCacheKey({ token: safeToken, qr: qrValue, title, org, when, attendee, location: event?.location || "" });
  let jpeg = readRenderCache("ticket", key);
  if (!jpeg) {
    // Only renders count against the per-IP limit; repeat downloads are free.
    if (!(await checkRateLimitById("ticketDownload", `ip:${getClientIpFromHeaders(request.headers)}`))) return retryLater("Too many ticket downloads. Try again shortly.", 429);
    try {
      jpeg = await renderTicket();
    } catch (error) {
      if (error instanceof HeavyImageBusyError) return retryLater("The server is busy. Try again shortly.", 503);
      throw error;
    }
    writeRenderCache("ticket", key, jpeg, TICKET_CACHE);
  }
  async function renderTicket() {
    const qr = await QRCode.toString(qrValue, { type: "svg", width: 520, margin: 0, color: { dark: "#111111", light: "#ffffff" } });
    const svg = `<?xml version="1.0" encoding="UTF-8"?><svg xmlns="http://www.w3.org/2000/svg" width="1200" height="1400" viewBox="0 0 1200 1400"><style>text{font-family:'DejaVu Sans',sans-serif}.title{font-size:64px;font-weight:700;fill:#1d1b20}.label{font-size:28px;fill:#49454f}.detail{font-size:42px;fill:#1d1b20}</style><rect width="1200" height="1400" fill="#ffffff"/><text x="80" y="95" fill="#1d1b20" font-size="40">${esc(org)}</text><text x="80" y="180" fill="#1d1b20" font-size="70" font-weight="700">EVENT TICKET</text><text class="title" x="80" y="340">${esc(title)}</text><text class="label" x="80" y="450">ATTENDEE</text><text class="detail" x="80" y="510">${esc(attendee)}</text><text class="label" x="80" y="610">WHEN</text><text class="detail" x="80" y="670">${esc(when)}</text><text class="label" x="80" y="750">${esc(event?.location || "")}</text><rect x="310" y="790" width="580" height="580" rx="18" fill="#fff" stroke="#cac4d0" stroke-width="3"/><g transform="translate(340 820)">${qr}</g></svg>`;
    return withHeavyImageSlot(() => sharp(Buffer.from(svg)).flatten({ background: "#ffffff" }).jpeg({ quality: 92, chromaSubsampling: "4:4:4" }).toBuffer());
  }
  return new Response(new Uint8Array(jpeg), { headers: { "Content-Type": "image/jpeg", "Content-Disposition": `attachment; filename="${file(title)}-ticket.jpg"`, "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" } });
}
