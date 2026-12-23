/**
 * The commit a running image was built from, so operators can check which
 * release is deployed. The Dockerfile records it from the `YUYU_BUILD_SHA`
 * build argument (the workflows pass the commit they built). It is shown only
 * to operators: on the authenticated readiness probe (`/api/health/db`, header
 * `X-Yuyu-Build`) and under Super admin -> Monitoring, never on a public route,
 * because it would tell anyone which fixes a deployment does not have yet.
 *
 * Returns the first 12 hex characters, or null when the build recorded none
 * or the value is not a commit hash.
 */
export function buildCommit(env: Record<string, string | undefined> = process.env): string | null {
  const value = env.YUYU_BUILD_SHA?.trim().toLowerCase() ?? "";
  return /^[0-9a-f]{7,40}$/.test(value) ? value.slice(0, 12) : null;
}
