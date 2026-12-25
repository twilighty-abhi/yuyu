import type { FollowSource } from "@/lib/followers/rules";

/**
 * A guest's follow request (`POST /api/follow`, docs/FOLLOWERS.md). The
 * answer is the same for every valid address: a confirmation email is on
 * its way unless the address already follows.
 */
export async function requestFollowByEmailClient(input: { organisationSlug: string; email: string; source: FollowSource }): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const response = await fetch("/api/follow", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
    const body = (await response.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
    if (response.ok && body?.ok) return { ok: true };
    return { ok: false, error: body?.error ?? "Could not send the confirmation email. Please try again." };
  } catch {
    return { ok: false, error: "Could not reach the server. Check your connection and try again." };
  }
}
