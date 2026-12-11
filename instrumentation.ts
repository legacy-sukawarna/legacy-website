import type { Instrumentation } from "next";

export const register = async () => {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { initializeErrorTracking } = await import("./lib/error-tracking");
    initializeErrorTracking();
    const { initializeHttpObservability } = await import("./lib/http-observability");
    initializeHttpObservability();
  }
};

export const onRequestError: Instrumentation.onRequestError = async (error, request, context) => {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const [{ reportServerError }, { getActiveRequestContext }] = await Promise.all([
      import("./lib/error-tracking"),
      import("./lib/http-observability"),
    ]);
    const digest =
      typeof error === "object" && error !== null && "digest" in error && typeof error.digest === "string"
        ? error.digest
        : undefined;
    const active = getActiveRequestContext();
    await reportServerError(error, {
      digest,
      requestId: active?.requestId,
      route: context?.routePath || active?.route,
      method: request?.method || active?.method,
      mechanism: "http_handler",
    });
  }
};
