"use client";

import { Printer } from "lucide-react";
import { Button } from "@/components/ui/button";

/** Opens the browser's print dialog for the print-all-passes page. */
export function PrintPassesButton() {
  return (
    <Button variant="primary" startIcon={<Printer />} onClick={() => window.print()}>
      Print
    </Button>
  );
}
