"use client";

import QRCode from "react-qr-code";
import { Copy, Download } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/feedback/ToastProvider";

/** A file name made from the group slug: letters, digits and dashes only. */
export function groupQrFileName(groupSlug: string, extension: "png" | "svg"): string {
  const safe = groupSlug.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "event-group";
  return `${safe}-qr.${extension}`;
}

function save(href: string, fileName: string) {
  const link = document.createElement("a");
  link.href = href;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
}

/**
 * The published group page's address (docs/EVENT_GROUPS.md) with a copy
 * button and a QR code to download for a poster. The QR holds only the
 * public page URL, never a pass or manage token.
 */
export function GroupLinkShare({ url, groupSlug }: { url: string; groupSlug: string }) {
  const { showToast } = useToast();

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
      showToast("Group page link copied.", "success");
    } catch {
      showToast("Could not copy to the clipboard.", "error");
    }
  };

  const download = async (format: "png" | "svg") => {
    try {
      const qr = (await import("qrcode")).default;
      if (format === "png") {
        save(await qr.toDataURL(url, { width: 1024, margin: 2, errorCorrectionLevel: "M" }), groupQrFileName(groupSlug, "png"));
      } else {
        const svg = await qr.toString(url, { type: "svg", margin: 2, errorCorrectionLevel: "M" });
        const objectUrl = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
        save(objectUrl, groupQrFileName(groupSlug, "svg"));
        window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1_000);
      }
    } catch {
      showToast("Could not create the QR code.", "error");
    }
  };

  return (
    <div className="flex flex-col gap-4 rounded-lg border border-line bg-canvas p-4 sm:flex-row sm:items-center">
      <div className="w-24 shrink-0 rounded-md bg-white p-1.5">
        <QRCode value={url} size={84} bgColor="#FFFFFF" fgColor="#111111" level="M" title="Group page QR code" style={{ height: "auto", maxWidth: "100%", width: "100%" }} />
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <p className="text-body-ui font-semibold text-ink">Share the group page</p>
        <p className="break-all text-caption text-ink-muted">{url}</p>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="secondary" startIcon={<Copy />} onClick={copy}>
            Copy link
          </Button>
          <Button size="sm" variant="secondary" startIcon={<Download />} onClick={() => download("png")}>
            Download QR code (PNG)
          </Button>
          <Button size="sm" variant="secondary" startIcon={<Download />} onClick={() => download("svg")}>
            Download SVG
          </Button>
        </div>
      </div>
    </div>
  );
}
