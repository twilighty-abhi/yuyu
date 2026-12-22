import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { loadInstanceLogoPng } from "@/lib/instanceLogoImage";

type Context = { params: Promise<{ file: string }> };

const missingHeaders = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };

/**
 * The super-admin's instance logo as PNG (`/api/instance-logo/<uuid>.png`)
 * for email clients that can't show WebP. Public, like every uploaded image;
 * each upload gets a new id, so the response is immutable.
 */
export async function GET(_request: NextRequest, { params }: Context) {
  try {
    const { file } = await params;
    const match = /^([0-9a-f-]{36})\.png$/.exec(file);
    const logo = match ? await loadInstanceLogoPng(match[1]!) : null;
    if (!logo) return new NextResponse("Not Found", { status: 404, headers: missingHeaders });
    return new Response(Uint8Array.from(logo.body).buffer, {
      headers: {
        "Content-Type": "image/png",
        "Content-Disposition": "inline",
        "Cross-Origin-Resource-Policy": "cross-origin",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "public, max-age=31536000, immutable",
      },
    });
  } catch {
    console.error("[instance logo] Failed to render the PNG logo.");
    return new NextResponse("Internal Server Error", { status: 500, headers: missingHeaders });
  }
}
