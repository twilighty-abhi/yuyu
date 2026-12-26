import { isUserRateLimited } from "@/lib/actionRateLimit";
import { listAppPushDevices, removeAccountPushDevice, setAccountPushCategories } from "@/lib/core/push";
import { z } from "@/lib/zod";
import { mobileError, mobileOk, notFound, parseJsonBody } from "@/lib/mobile/http";
import { authedMobileRoute } from "@/lib/mobile/route";
import { pushCategorySchema, pushDeviceResultDtoSchema } from "@/lib/mobile/schemas";

/*
 * One of the caller's push devices (docs/PUSH_NOTIFICATIONS.md, part 2):
 * choose its categories, or remove it. Any of the account's own devices,
 * browsers included, as on Account → Notifications; anyone else's device is
 * NOT_FOUND.
 */

const DEVICE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const categoriesSchema = z.object({ mutedCategories: z.array(pushCategorySchema).max(4) }).strict();

export const PATCH = authedMobileRoute<{ deviceId: string }>("PATCH /api/mobile/v1/me/push-devices/:deviceId", async (request, { deviceId }, { auth }) => {
  if (!DEVICE_ID.test(deviceId ?? "")) return notFound();
  if (await isUserRateLimited("pushDevice", auth.userId)) return mobileError("RATE_LIMITED");
  const body = await parseJsonBody(request, categoriesSchema);
  if ("response" in body) return body.response;
  const result = await setAccountPushCategories(auth.userId, { deviceId, mutedCategories: body.data.mutedCategories });
  if (!result.ok) return notFound();
  const device = (await listAppPushDevices(auth.userId, auth.sessionId)).find((row) => row.id === deviceId);
  if (!device) return notFound();
  return mobileOk(pushDeviceResultDtoSchema.parse({ device }));
});

export const DELETE = authedMobileRoute<{ deviceId: string }>("DELETE /api/mobile/v1/me/push-devices/:deviceId", async (_request, { deviceId }, { auth }) => {
  if (!DEVICE_ID.test(deviceId ?? "")) return notFound();
  if (await isUserRateLimited("pushDevice", auth.userId)) return mobileError("RATE_LIMITED");
  const result = await removeAccountPushDevice(auth.userId, { deviceId });
  if (!result.ok || !result.data?.removed) return notFound();
  return mobileOk(null);
});
