"use client";

import { useRef } from "react";
import QRCode from "react-qr-code";
import { Download } from "lucide-react";
import { Button } from "@/components/ui/button";

/**
 * A sponsor's booth QR (docs/SPONSOR_PORTAL.md, "Leads"), with the link
 * written out and an SVG download for printing the booth sign. The code
 * opens the booth page, where guests choose what to share.
 */
export function BoothQrCode({ url, sponsorName }: { url: string; sponsorName: string }) {
  const wrapper = useRef<HTMLDivElement>(null);

  function download() {
    const svg = wrapper.current?.querySelector("svg");
    if (!svg) return;
    const clone = svg.cloneNode(true) as SVGSVGElement;
    clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
    clone.removeAttribute("style");
    clone.setAttribute("width", "1024");
    clone.setAttribute("height", "1024");
    const blob = new Blob([new XMLSerializer().serializeToString(clone)], { type: "image/svg+xml" });
    const href = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = href;
    link.download = `booth-qr-${sponsorName.replace(/[^\w-]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").toLowerCase() || "sponsor"}.svg`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(href);
  }

  return (
    <div className="flex flex-col items-start gap-3 sm:flex-row sm:items-center">
      {/* Dark on white in both colour modes so phones can read it. */}
      <div ref={wrapper} role="img" aria-label={`Booth QR code for ${sponsorName}`} className="w-[160px] shrink-0 rounded-md bg-white p-2.5">
        <QRCode value={url} size={240} bgColor="#FFFFFF" fgColor="#111111" level="M" aria-hidden style={{ height: "auto", maxWidth: "100%", width: "100%" }} />
      </div>
      <div className="flex min-w-0 flex-col gap-2">
        <p className="break-all text-caption text-ink-muted" data-testid="booth-link">
          {url}
        </p>
        <Button type="button" size="sm" variant="secondary" startIcon={<Download />} onClick={download}>
          Download QR (SVG)
        </Button>
      </div>
    </div>
  );
}
