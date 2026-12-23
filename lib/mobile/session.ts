import "server-only";

import { z } from "@/lib/zod";
import { prisma } from "@/lib/db";
import { mobileDeviceToken } from "@/lib/knownDevice";
import type { IssuedMobileSession } from "@/lib/mobileAuth";
import { mobileUserSelect, toUserDto } from "@/lib/mobile/dto";
import { sessionDtoSchema } from "@/lib/mobile/schemas";

export const deviceFieldsSchema = {
  deviceName: z.string().trim().max(120).optional(),
  platform: z.enum(["android", "ios"]).optional(),
};

export async function sessionDto(issued: IssuedMobileSession, userId: string, baseUrl: string) {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: mobileUserSelect });
  return sessionDtoSchema.parse({
    accessToken: issued.accessToken,
    accessTokenExpiresAt: issued.accessTokenExpiresAt.toISOString(),
    refreshToken: issued.refreshToken,
    refreshTokenExpiresAt: issued.refreshTokenExpiresAt.toISOString(),
    user: toUserDto(user, baseUrl),
    // Minted for the version the session was issued for, not a fresh read: a
    // "sign out everywhere" in between leaves both the session and token stale.
    ...deviceTokenField(user.id, user.email, issued.sessionVersion),
  });
}

/**
 * Contract 1.6.0: proof that this app signed in to this account
 * (lib/knownDevice.ts), fresh with every sign-in and refresh. Best effort:
 * without a usable signing secret the session is still returned, without it.
 */
function deviceTokenField(userId: string, email: string | null, sessionVersion: number) {
  if (!email) return {};
  try {
    return { deviceToken: mobileDeviceToken(userId, email, sessionVersion) };
  } catch {
    return {};
  }
}
