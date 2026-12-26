import { withApiMonitoring } from "@/lib/apiMonitor";
import { apiResourceIdSchema } from "@/lib/api/v1/schemas";
import { handleMachineApiWrite, undoApiCheckIn } from "@/lib/api/v1/writes";
import { writeError } from "@/lib/api/v1/writeResults";

type Context = { params: Promise<{ eventId: string; registrationId: string }> };

/** Undo a check-in (docs/API.md#writes). */
export const POST = withApiMonitoring(
  "POST /api/v1/events/:eventId/registrations/:registrationId/undo-check-in",
  async (request: Request, routeContext: Context) =>
    handleMachineApiWrite(request, "checkins:write", async ({ context, body }) => {
      const params = await routeContext.params;
      const eventId = apiResourceIdSchema.safeParse(params.eventId);
      const registrationId = apiResourceIdSchema.safeParse(params.registrationId);
      if (!eventId.success || !registrationId.success) return writeError("INVALID_REQUEST");
      return undoApiCheckIn(context, eventId.data, registrationId.data, body);
    }),
);
