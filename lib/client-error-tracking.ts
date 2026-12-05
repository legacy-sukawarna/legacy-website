import type * as Sentry from "@sentry/browser";

const DIGEST = /^[0-9]{1,16}$/;

const errorDigest = (error: unknown): string | undefined => {
  try {
    const value = typeof error === "object" && error !== null && "digest" in error ? error.digest : undefined;
    return typeof value === "string" && DIGEST.test(value) ? value : undefined;
  } catch {
    return undefined;
  }
};

const sanitizeErrorEvent = (event: Sentry.ErrorEvent): Sentry.ErrorEvent => {
  const digest = event.tags?.error_digest;
  return {
    type: undefined,
    event_id: event.event_id,
    timestamp: event.timestamp,
    platform: "javascript",
    level: "error",
    environment: event.environment === "production" ? "production" : "development",
    exception: { values: [{ type: "UnhandledApplicationError", value: "Unhandled application error" }] },
    tags: {
      component: "frontend",
      ...(typeof digest === "string" && DIGEST.test(digest) ? { error_digest: digest } : {}),
    },
  };
};

export const initializeClientErrorTracking = (): void => {
  const dsn = process.env.NEXT_PUBLIC_SENTRY_DSN?.trim();
  if (!dsn) return;
  const clientReady = import("@sentry/browser").then((Sentry) => Sentry.init({
    dsn,
    environment: process.env.NODE_ENV === "production" ? "production" : "development",
    defaultIntegrations: false,
    transportOptions: { fetchOptions: { credentials: "omit", referrerPolicy: "no-referrer" } },
    beforeSend: sanitizeErrorEvent,
    beforeBreadcrumb: () => null,
    maxBreadcrumbs: 0,
    sendClientReports: false,
    tracesSampleRate: 0,
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      databaseQueryData: false,
      genAI: { inputs: false, outputs: false },
      graphQL: { document: false, variables: false },
      mcp: { inputs: false, outputs: false },
    },
  })).catch(() => undefined);
  const report = (error: unknown): void => {
    const digest = errorDigest(error);
    void clientReady.then((client) => client?.captureEvent({
      level: "error",
      exception: { values: [{ type: "UnhandledApplicationError", value: "Unhandled application error" }] },
      tags: digest ? { error_digest: digest } : {},
    })).catch(() => undefined);
  };
  window.addEventListener("error", (event) => report(event.error));
  window.addEventListener("unhandledrejection", (event) => report(event.reason));
};
