import { NextResponse } from "next/server";
import { withApiMonitoring } from "@/lib/apiMonitor";
import { handleMachineApiRequest } from "@/lib/api/v1/handler";
import { apiError } from "@/lib/api/v1/errors";
import { decodeCursor } from "@/lib/api/v1/pagination";
import { apiResourceIdSchema, teamCollectionQuerySchema } from "@/lib/api/v1/schemas";
import { listApiTeams } from "@/lib/api/v1/teams";

type Context = { params: Promise<{ eventId: string }> };

export const GET = withApiMonitoring(
  "GET /api/v1/events/:eventId/teams",
  async (request: Request, routeContext: Context) =>
    handleMachineApiRequest(request, "teams:read", async (context) => {
      const eventId = apiResourceIdSchema.safeParse((await routeContext.params).eventId);
      if (!eventId.success) return apiError("INVALID_REQUEST", 400);
      const query = teamCollectionQuerySchema.safeParse(Object.fromEntries(new URL(request.url).searchParams.entries()));
      if (!query.success) return apiError("INVALID_REQUEST", 400);
      const cursor = decodeCursor(query.data.cursor);
      if (query.data.cursor && !cursor) return apiError("INVALID_REQUEST", 400);

      const response = await listApiTeams(context.organisationId, eventId.data, {
        limit: query.data.limit,
        cursor,
        status: query.data.status,
      });
      if (!response) return apiError("RESOURCE_NOT_FOUND", 404);
      return NextResponse.json(response, { headers: { "Cache-Control": "no-store" } });
    }, { limiter: "apiRead" }),
);
