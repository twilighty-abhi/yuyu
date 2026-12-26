"use server";

import { auth } from "@/lib/auth";
import { setSponsorReportSharedForUser } from "@/lib/core/sponsorReport";
import type { ActionResult } from "./org";

/*
 * The sponsor report (docs/SPONSOR_PORTAL.md, "Report"). A thin wrapper over
 * lib/core/sponsorReport.ts, which validates and checks MANAGE_SPONSORS.
 */

/** Event page → Sponsors: show (or stop showing) the report in a sponsor's portal. */
export async function setSponsorReportShared(input: unknown): Promise<ActionResult<{ shared: boolean }>> {
  const session = await auth();
  return setSponsorReportSharedForUser(session?.user?.id ?? null, input);
}
