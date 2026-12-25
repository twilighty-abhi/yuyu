/** The per-client machine API buckets in lib/rateLimit.ts: reads are cheap, writes are not. */
export type MachineApiLimiter = "apiRead" | "apiWrite";

/**
 * The bucket a machine API request counts against. Safe methods (GET, HEAD)
 * use `apiRead` unless the route names a bucket; every other method uses
 * `apiWrite` whatever the route asks for, so a write can never be counted
 * in the larger read bucket by mistake.
 */
export function machineApiLimiterFor(method: string, requested?: MachineApiLimiter): MachineApiLimiter {
  const safe = method.toUpperCase() === "GET" || method.toUpperCase() === "HEAD";
  if (!safe) return "apiWrite";
  return requested ?? "apiRead";
}
