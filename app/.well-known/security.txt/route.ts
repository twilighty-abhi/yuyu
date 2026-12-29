import { securityTxt } from "@/lib/securityTxt";

export const dynamic = "force-dynamic";

/** RFC 9116 security contact (lib/securityTxt.ts). */
export function GET() {
  return new Response(securityTxt(process.env.NEXT_PUBLIC_BASE_URL, new Date(), process.env.SECURITY_CONTACT), {
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=86400", "X-Content-Type-Options": "nosniff" },
  });
}
