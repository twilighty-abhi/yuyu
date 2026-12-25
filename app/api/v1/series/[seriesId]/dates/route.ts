import { NextResponse } from "next/server";
import { withApiMonitoring } from "@/lib/apiMonitor";
import { handleMachineApiRequest } from "@/lib/api/v1/handler";
import { apiError } from "@/lib/api/v1/errors";
import { decodeCursor } from "@/lib/api/v1/pagination";
import { apiResourceIdSchema, seriesDatesQuerySchema } from "@/lib/api/v1/schemas";
import { listApiSeriesDates } from "@/lib/api/v1/series";

type Context = { params: Promise<{ seriesId: string }> };

export const GET = withApiMonitoring(
  "GET /api/v1/series/:seriesId/dates",
  async (request: Request, routeContext: Context) =>
    handleMachineApiRequest(request, "series:read", async (context) => {
      const seriesId = apiResourceIdSchema.safeParse((await routeContext.params).seriesId);
      if (!seriesId.success) return apiError("INVALID_REQUEST", 400);
      const query = seriesDatesQuerySchema.safeParse(Object.fromEntries(new URL(request.url).searchParams.entries()));
      if (!query.success) return apiError("INVALID_REQUEST", 400);
      const cursor = decodeCursor(query.data.cursor);
      if (query.data.cursor && !cursor) return apiError("INVALID_REQUEST", 400);

      const response = await listApiSeriesDates(context.organisationId, seriesId.data, {
        limit: query.data.limit,
        cursor,
        from: query.data.from,
        to: query.data.to,
      });
      if (!response) return apiError("RESOURCE_NOT_FOUND", 404);
      return NextResponse.json(response, { headers: { "Cache-Control": "no-store" } });
    }, { limiter: "apiRead" }),
);
