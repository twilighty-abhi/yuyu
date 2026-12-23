import type { Instrumentation } from "next";

export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { enforceRuntimeEnvironment, announceRelaxedTransport } = await import("@/lib/env");
    // A refused production configuration logs every problem and exits with
    // status 1, rather than leaving a server that answers 500 to everything.
    enforceRuntimeEnvironment();
    const { installOpsAlertForwarding, reportOpsAlert } = await import("@/lib/opsAlerts");
    installOpsAlertForwarding();
    announceRelaxedTransport();
    reportOpsAlert({ level: "info", source: "lifecycle", title: "Instance started", context: { pid: process.pid, node: process.version } });
    const { startOutboxWorker } = await import("@/lib/outboxWorker");
    startOutboxWorker();
    // Posture warning for the server log and the alerts webhook; not awaited.
    const { warnIfSuperAdminHasNoAuthenticator } = await import("@/lib/superAdminPosture");
    void warnIfSuperAdminHasNoAuthenticator();
  }
}

const ROUTE_TYPE_LABEL: Record<string, string> = {
  render: "Page render failed",
  route: "API route failed",
  action: "Server action failed",
  proxy: "Proxy failed",
};

export const onRequestError: Instrumentation.onRequestError = async (error, request, context) => {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { deliverOpsAlert, isClientDisconnectNoise, isInvalidTextInputNoise, sanitizeAlertPath } = await import("@/lib/opsAlerts");
  // A browser that navigates away or closes mid-stream makes React abort the
  // render with "The destination stream closed early." Next.js 16 logs it with
  // a digest and reports it here, but nothing failed on the server, so it is
  // not an ops alert (the console forwarding already drops the same line).
  if (isClientDisconnectNoise([error])) return;
  // The database refused a NUL character the client sent: invalid input, not
  // a server fault (lib/nulCharacter.ts).
  if (isInvalidTextInputNoise([error])) return;
  // The route pattern (e.g. /ticket/[token]) is used rather than the request
  // path, which can carry bearer capabilities.
  await deliverOpsAlert({
    level: "error",
    source: "request",
    title: ROUTE_TYPE_LABEL[context.routeType] ?? "Request failed",
    error,
    context: { route: sanitizeAlertPath(context.routePath), method: request.method },
  });
};
