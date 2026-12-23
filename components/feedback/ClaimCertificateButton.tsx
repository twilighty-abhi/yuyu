"use client";

import { useState, useTransition } from "react";
import { Download } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/display";

/** Confirms the claim from an e-mailed certificate link, then offers the download. */
export function ClaimCertificateButton({ claim }: { claim: string }) {
  const [error, setError] = useState<string | null>(null);
  const [certificateToken, setCertificateToken] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  if (certificateToken) {
    return (
      <div role="status" className="flex flex-col items-start gap-4">
        <p className="text-body-l text-ink">Your certificate is ready.</p>
        <Button asChild variant="accent" size="lg">
          <a href={`/api/feedback/certificate/${certificateToken}`}>
            <Download aria-hidden className="size-[18px]" />
            Download certificate (JPG)
          </a>
        </Button>
      </div>
    );
  }

  return (
    <div className="flex flex-col items-start gap-4">
      {error ? <Callout tone="danger" role="alert">{error}</Callout> : null}
      <Button
        type="button"
        variant="accent"
        size="lg"
        disabled={pending}
        onClick={() => {
          setError(null);
          startTransition(async () => {
            const response = await fetch("/api/feedback/certificate/claim", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ claim }) });
            const result = (await response.json().catch(() => ({}))) as { ok?: boolean; error?: string; data?: { certificateToken?: string } };
            if (!response.ok || !result.ok || !result.data?.certificateToken) {
              setError(result.error ?? "Could not get the certificate.");
              return;
            }
            setCertificateToken(result.data.certificateToken);
          });
        }}
      >
        {pending ? "Getting your certificate…" : "Yes, I sent this feedback: get my certificate"}
      </Button>
    </div>
  );
}
