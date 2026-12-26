import { withApiMonitoring } from "@/lib/apiMonitor";
import { apiResourceIdSchema } from "@/lib/api/v1/schemas";
import { handleMachineApiWrite, publishApiEvent } from "@/lib/api/v1/writes";
import { writeError } from "@/lib/api/v1/writeResults";

type Context = { params: Promise<{ eventId: string }> };

/** Publish an event (docs/API.md#writes). */
export const POST = withApiMonitoring(
  "POST /api/v1/events/:eventId/publish",
  async (request: Request, routeContext: Context) =>
    handleMachineApiWrite(request, "events:publish", async ({ context, body }) => {
      const eventId = apiResourceIdSchema.safeParse((await routeContext.params).eventId);
      if (!eventId.success) return writeError("INVALID_REQUEST");
      return publishApiEvent(context, eventId.data, body);
    }),
);
