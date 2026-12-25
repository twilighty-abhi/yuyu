import { NextResponse } from "next/server";
import { withApiMonitoring } from "@/lib/apiMonitor";
import { handleMachineApiRequest } from "@/lib/api/v1/handler";
import { apiError } from "@/lib/api/v1/errors";
import { decodeFeedCursor } from "@/lib/api/v1/pagination";
import { apiResourceIdSchema, checkInChangesQuerySchema } from "@/lib/api/v1/schemas";
import { feedPositionBefore } from "@/lib/api/v1/checkInFeed";
import { listApiCheckInChanges } from "@/lib/api/v1/checkIns";

type Context = { params: Promise<{ eventId: string }> };

export const GET = withApiMonitoring(
  "GET /api/v1/events/:eventId/check-ins",
  async (request: Request, routeContext: Context) =>
    handleMachineApiRequest(request, "checkins:read", async (context) => {
      const eventId = apiResourceIdSchema.safeParse((await routeContext.params).eventId);
      if (!eventId.success) return apiError("INVALID_REQUEST", 400);
      const query = checkInChangesQuerySchema.safeParse(Object.fromEntries(new URL(request.url).searchParams.entries()));
      if (!query.success) return apiError("INVALID_REQUEST", 400);
      const cursor = decodeFeedCursor(query.data.cursor);
      if (query.data.cursor && !cursor) return apiError("INVALID_REQUEST", 400);
      const from = cursor ?? (query.data.since ? feedPositionBefore(new Date(query.data.since)) : null);

      const response = await listApiCheckInChanges(context.organisationId, eventId.data, { limit: query.data.limit, from });
      if (!response) return apiError("RESOURCE_NOT_FOUND", 404);
      return NextResponse.json(response, { headers: { "Cache-Control": "no-store" } });
    }, { limiter: "apiRead" }),
);
