import { NextResponse } from "next/server";
import { withApiMonitoring } from "@/lib/apiMonitor";
import { handleMachineApiRequest } from "@/lib/api/v1/handler";
import { apiError } from "@/lib/api/v1/errors";
import { apiResourceIdSchema, emptyQuerySchema } from "@/lib/api/v1/schemas";
import { getApiSeries } from "@/lib/api/v1/series";

type Context = { params: Promise<{ seriesId: string }> };

export const GET = withApiMonitoring(
  "GET /api/v1/series/:seriesId",
  async (request: Request, routeContext: Context) =>
    handleMachineApiRequest(request, "series:read", async (context) => {
      const query = emptyQuerySchema.safeParse(Object.fromEntries(new URL(request.url).searchParams.entries()));
      if (!query.success) return apiError("INVALID_REQUEST", 400);
      const seriesId = apiResourceIdSchema.safeParse((await routeContext.params).seriesId);
      if (!seriesId.success) return apiError("INVALID_REQUEST", 400);

      const response = await getApiSeries(context.organisationId, seriesId.data);
      if (!response) return apiError("RESOURCE_NOT_FOUND", 404);
      return NextResponse.json(response, { headers: { "Cache-Control": "no-store" } });
    }, { limiter: "apiRead" }),
);
