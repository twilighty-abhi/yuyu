import { NextResponse } from "next/server";
import { withApiMonitoring } from "@/lib/apiMonitor";
import { handleMachineApiRequest } from "@/lib/api/v1/handler";
import { apiError } from "@/lib/api/v1/errors";
import { decodeCursor } from "@/lib/api/v1/pagination";
import { collectionQuerySchema } from "@/lib/api/v1/schemas";
import { listApiSeries } from "@/lib/api/v1/series";

export const GET = withApiMonitoring("GET /api/v1/series", async (request: Request) =>
  handleMachineApiRequest(request, "series:read", async (context) => {
    const parsed = collectionQuerySchema.safeParse(Object.fromEntries(new URL(request.url).searchParams.entries()));
    if (!parsed.success) return apiError("INVALID_REQUEST", 400);
    const cursor = decodeCursor(parsed.data.cursor);
    if (parsed.data.cursor && !cursor) return apiError("INVALID_REQUEST", 400);

    const response = await listApiSeries(context.organisationId, parsed.data.limit, cursor);
    return NextResponse.json(response, { headers: { "Cache-Control": "no-store" } });
  }, { limiter: "apiRead" }),
);
