import { NextResponse } from "next/server";
import { withApiMonitoring } from "@/lib/apiMonitor";
import { handleMachineApiRequest } from "@/lib/api/v1/handler";
import { apiError } from "@/lib/api/v1/errors";
import { decodeCursor } from "@/lib/api/v1/pagination";
import { apiResourceIdSchema, registrationCollectionQuerySchema } from "@/lib/api/v1/schemas";
import { hasIncludeScopes } from "@/lib/api/v1/registrationDto";
import { listApiRegistrations } from "@/lib/api/v1/registrations";
import { createApiRegistration, handleMachineApiWrite } from "@/lib/api/v1/writes";
import { writeError } from "@/lib/api/v1/writeResults";

type Context = { params: Promise<{ eventId: string }> };

export const GET = withApiMonitoring(
  "GET /api/v1/events/:eventId/registrations",
  async (request: Request, routeContext: Context) =>
    handleMachineApiRequest(request, "registrations:read", async (context) => {
      const eventId = apiResourceIdSchema.safeParse((await routeContext.params).eventId);
      if (!eventId.success) return apiError("INVALID_REQUEST", 400);
      const query = registrationCollectionQuerySchema.safeParse(Object.fromEntries(new URL(request.url).searchParams.entries()));
      if (!query.success) return apiError("INVALID_REQUEST", 400);
      const includes = query.data.include ?? [];
      if (!hasIncludeScopes(includes, context.scopes)) return apiError("INSUFFICIENT_SCOPE", 403);
      const cursor = decodeCursor(query.data.cursor);
      if (query.data.cursor && !cursor) return apiError("INVALID_REQUEST", 400);

      const response = await listApiRegistrations(context.organisationId, eventId.data, {
        limit: query.data.limit,
        cursor,
        status: query.data.status,
        includes,
      });
      if (!response) return apiError("RESOURCE_NOT_FOUND", 404);
      return NextResponse.json(response, { headers: { "Cache-Control": "no-store" } });
    }, { limiter: "apiRead" }),
);

/** Register someone for an event through reserveRsvp (docs/API.md#writes). */
export const POST = withApiMonitoring(
  "POST /api/v1/events/:eventId/registrations",
  async (request: Request, routeContext: Context) =>
    handleMachineApiWrite(request, "registrations:write", async ({ context, body }) => {
      const eventId = apiResourceIdSchema.safeParse((await routeContext.params).eventId);
      if (!eventId.success) return writeError("INVALID_REQUEST");
      return createApiRegistration(context, eventId.data, body);
    }),
);
