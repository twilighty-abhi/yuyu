/*
 * CPU time this process spent while `work` ran, in milliseconds.
 *
 * Tests that guard against runaway work (catastrophic regex backtracking,
 * unbounded expansion, a slow image encoder) measure CPU, not the wall clock.
 * In a full parallel run on a busy machine a test process can wait for a core
 * for tens of milliseconds, sometimes seconds, and a wall-clock bound counts
 * that waiting as slowness. CPU time counts only the work, of every thread of
 * the process (libvips included), so measure one thing at a time.
 */
function elapsedMs(before: NodeJS.CpuUsage) {
  const used = process.cpuUsage(before);
  return (used.user + used.system) / 1000;
}

export function cpuMs(work: () => unknown): number {
  const before = process.cpuUsage();
  work();
  return elapsedMs(before);
}

export async function cpuMsAsync<T>(work: () => Promise<T>): Promise<{ value: T; ms: number }> {
  const before = process.cpuUsage();
  const value = await work();
  return { value, ms: elapsedMs(before) };
}
