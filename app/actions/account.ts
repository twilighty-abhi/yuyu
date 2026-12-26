"use server";

import { revalidatePath } from "next/cache";
import bcrypt from "bcryptjs";
import { newPasswordSchema } from "@/lib/passwordPolicy";
import { z } from "@/lib/zod";
import { prisma } from "@/lib/db";
import { requireAuth } from "@/lib/permissions";
import { hasRecentAuthentication } from "@/lib/reauth";
import { isActionRateLimited } from "@/lib/actionRateLimit";
import { flattenZodErrors } from "./utils";
import type { ActionResult } from "./org";
import { updateAccountProfileForUser } from "@/lib/core/accountProfile";
import { revokeUserMobileSessions } from "@/lib/mobileAuth";
import { revokePersonalCalendarFeed } from "@/lib/core/calendarFeeds";
import { revokeMcpGrantsForUser } from "@/lib/core/mcpConnections";

const updatePasswordSchema = z
  .object({
    currentPassword: z.string().max(128).optional(),
    newPassword: newPasswordSchema,
    confirmPassword: z.string().max(128),
  })
  .refine((input) => input.newPassword === input.confirmPassword, {
    message: "New passwords do not match",
    path: ["confirmPassword"],
  });

export async function updateAccountProfile(
  input: unknown,
): Promise<ActionResult<{ name: string; profileImageUrl: string | null }>> {
  const session = await requireAuth();
  // Shared with the mobile API (lib/core/accountProfile.ts).
  return updateAccountProfileForUser(session.user.id, input);
}

export async function updateAccountPassword(
  input: unknown,
): Promise<ActionResult<{ passwordSet: true }>> {
  const session = await requireAuth();
  if (await isActionRateLimited("auth", session.user.id)) {
    return { ok: false, error: "Too many attempts. Please try again later." };
  }

  const parsed = updatePasswordSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: "Invalid input.",
      fieldErrors: flattenZodErrors(parsed.error),
    };
  }

  const user = await prisma.user.findUnique({
    where: { id: session.user.id },
    select: { email: true, passwordHash: true, sessionVersion: true },
  });
  if (!user?.email)
    return {
      ok: false,
      error: "An email address is required to set a password.",
    };

  if (user.passwordHash) {
    if (!(await hasRecentAuthentication())) return { ok: false, error: "Sign in again before changing your password." };
    if (!parsed.data.currentPassword)
      return { ok: false, error: "Enter your current password." };
    if (
      !(await bcrypt.compare(parsed.data.currentPassword, user.passwordHash))
    ) {
      return { ok: false, error: "Current password is incorrect." };
    }
  } else if (!(await hasRecentAuthentication())) {
    return {
      ok: false,
      error: "Sign in with Google again before adding a password.",
    };
  }

  const passwordHash = await bcrypt.hash(parsed.data.newPassword, 12);
  const changed = await prisma.$transaction(async (tx) => {
    const updated = await tx.user.updateMany({
      where: { id: session.user.id, passwordHash: user.passwordHash, sessionVersion: user.sessionVersion },
      data: { passwordHash, sessionVersion: { increment: 1 } },
    });
    if (updated.count !== 1) return false;
    await tx.verificationToken.deleteMany({ where: { identifier: { in: [`reset:${user.email}`, `mfa:${session.user.id}`] } } });
    await tx.session.deleteMany({ where: { userId: session.user.id } });
    await revokeUserMobileSessions(tx, session.user.id);
    await revokePersonalCalendarFeed(tx, session.user.id);
    await revokeMcpGrantsForUser(tx, session.user.id);
    await tx.auditEvent.create({
      data: {
        action: user.passwordHash
          ? "ACCOUNT_PASSWORD_CHANGED"
          : "ACCOUNT_PASSWORD_ADDED",
        actorUserId: session.user.id,
        targetType: "User",
        targetId: session.user.id,
      },
    });
    return true;
  });
  if (!changed) return { ok: false, error: "Account security changed. Sign in again and retry." };
  revalidatePath("/account/security");

  return { ok: true, data: { passwordSet: true } };
}
