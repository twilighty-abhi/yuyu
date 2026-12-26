import { withApiMonitoring } from "@/lib/apiMonitor";
import { apiResourceIdSchema } from "@/lib/api/v1/schemas";
import { handleMachineApiWrite, decideApiRegistration } from "@/lib/api/v1/writes";
import { writeError } from "@/lib/api/v1/writeResults";

type Context = { params: Promise<{ eventId: string; registrationId: string }> };

/** Promote a registration from the waitlist (docs/API.md#writes). */
export const POST = withApiMonitoring(
  "POST /api/v1/events/:eventId/registrations/:registrationId/promote",
  async (request: Request, routeContext: Context) =>
    handleMachineApiWrite(request, "registrations:manage", async ({ context, body }) => {
      const params = await routeContext.params;
      const eventId = apiResourceIdSchema.safeParse(params.eventId);
      const registrationId = apiResourceIdSchema.safeParse(params.registrationId);
      if (!eventId.success || !registrationId.success) return writeError("INVALID_REQUEST");
      return decideApiRegistration(context, "promote", eventId.data, registrationId.data, body);
    }),
);
