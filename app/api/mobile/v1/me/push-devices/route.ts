import { isUserRateLimited } from "@/lib/actionRateLimit";
import { appPushAvailability, listAppPushDevices, registerAppPushDevice } from "@/lib/core/push";
import { PUSH_CATEGORIES, PUSH_CATEGORY_TEXT } from "@/lib/push/categories";
import { mobileError, mobileOk, readJsonBody } from "@/lib/mobile/http";
import { authedMobileRoute } from "@/lib/mobile/route";
import { pushDeviceResultDtoSchema, pushDevicesDtoSchema } from "@/lib/mobile/schemas";

/*
 * Push notifications in the Yuyu apps (docs/PUSH_NOTIFICATIONS.md, part 2;
 * contract 1.10.0), through the same core as Account → Notifications. The
 * caller's own devices only, never an endpoint or token. Registering ties
 * the phone's FCM or APNs token to this app session: signing the app out
 * deletes it.
 */

export const GET = authedMobileRoute("GET /api/mobile/v1/me/push-devices", async (_request, _params, { auth }) => {
  const [available, devices] = await Promise.all([appPushAvailability(), listAppPushDevices(auth.userId, auth.sessionId)]);
  return mobileOk(pushDevicesDtoSchema.parse({
    available,
    categories: PUSH_CATEGORIES.map((key) => ({ key, ...PUSH_CATEGORY_TEXT[key] })),
    devices,
  }));
});

export const POST = authedMobileRoute("POST /api/mobile/v1/me/push-devices", async (request, _params, { auth }) => {
  if (await isUserRateLimited("pushDevice", auth.userId)) return mobileError("RATE_LIMITED");
  const body = await readJsonBody(request, 8 * 1024);
  if ("response" in body) return body.response;
  const result = await registerAppPushDevice(auth.userId, auth.sessionId, body.value);
  if (!result.ok) {
    if (result.code === "UNAUTHENTICATED") return mobileError("UNAUTHENTICATED");
    if (result.code === "UNAVAILABLE") return mobileError("CONFLICT", result.error);
    return mobileError("INVALID_REQUEST", result.error, result.fieldErrors ? { fieldErrors: result.fieldErrors } : {});
  }
  return mobileOk(pushDeviceResultDtoSchema.parse({ device: { ...result.data.device, thisApp: true } }));
});
