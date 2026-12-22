import { NextResponse } from "next/server";
import { withApiMonitoring } from "@/lib/apiMonitor";

export const dynamic = "force-dynamic";

/**
 * Public liveness probe. It says only that the process answers: no uptime
 * (which differs per replica and dates the last restart or deploy), version
 * or dependency state. Readiness with detail is /api/health/db, behind
 * HEALTHCHECK_SECRET.
 */
export const GET = withApiMonitoring("GET /api/health", async () => {
  return NextResponse.json({
    ok: true,
    time: new Date().toISOString(),
  }, { headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
});
