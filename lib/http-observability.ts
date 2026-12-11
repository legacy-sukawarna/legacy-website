import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { subscribe } from "node:diagnostics_channel";
import { writeSync } from "node:fs";
import { IncomingMessage, ServerResponse } from "node:http";
import { recordHttpMetrics } from "./http-metrics.ts";

type RequestEvent = { request: IncomingMessage; response: ServerResponse };
type RequestSummary = { requestId?: string; route: string; method: string; started: number };

const requests = new WeakMap<ServerResponse, RequestSummary>();
const activeRequestStore = new AsyncLocalStorage<{ requestId?: string; route: string; method: string }>();
const methods = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const publicPaths = new Set(["/", "/sermons", "/yearly-verse", "/blog", "/api/youtube", "/icon.png", "/favicon.ico"]);
let initialized = false;

const isRequestEvent = (message: unknown): message is RequestEvent =>
  typeof message === "object" && message !== null &&
  "request" in message && message.request instanceof IncomingMessage &&
  "response" in message && message.response instanceof ServerResponse;

export const routeName = (url: string | undefined): string => {
  const path = url?.split("?", 1)[0] ?? "";
  if (publicPaths.has(path)) return path;
  if (/^\/blog\/[^/]+\/?$/.test(path)) return "/blog/[packageSlug]";
  if (/^\/blog\/[^/]+\/[^/]+\/?$/.test(path)) return "/blog/[packageSlug]/[postSlug]";
  if (path.startsWith("/_next/static/")) return "/_next/static/*";
  if (path === "/_next/image") return "/_next/image";
  return "other";
};

export const getActiveRequestContext = () => activeRequestStore.getStore();

export const initializeHttpObservability = () => {
  const logsEnabled = process.env.OBSERVABILITY_HTTP_LOGS === "true";
  const metricsEnabled = Boolean(process.env.METRICS_TOKEN?.trim());
  if ((!logsEnabled && !metricsEnabled) || initialized) return;
  initialized = true;

  subscribe("http.server.request.start", (message) => {
    try {
      if (!isRequestEvent(message)) return;
      if (message.request.url?.split("?", 1)[0] === "/api/metrics") return;
      const requestId = logsEnabled ? randomUUID() : undefined;
      const method = message.request.method ?? "";
      const safeMethod = methods.has(method) ? method : "OTHER";
      const route = routeName(message.request.url);
      if (requestId) message.response.setHeader("X-Request-ID", requestId);
      const summary = {
        requestId,
        route,
        method: safeMethod,
        started: performance.now(),
      };
      requests.set(message.response, summary);
      activeRequestStore.enterWith({ requestId, route, method: safeMethod });
    } catch {
      // Observability must not interrupt the application response.
    }
  });

  subscribe("http.server.response.finish", (message) => {
    try {
      if (!isRequestEvent(message)) return;
      const summary = requests.get(message.response);
      if (!summary) return;
      requests.delete(message.response);
      const seconds = Math.max(0, (performance.now() - summary.started) / 1000);
      if (metricsEnabled) recordHttpMetrics(summary.route, summary.method, message.response.statusCode, seconds);
      if (!summary.requestId) return;
      writeSync(1, JSON.stringify({
        schema: "personal.observability.v1",
        event: "http_request",
        route: summary.route,
        method: summary.method,
        status: message.response.statusCode,
        durationMs: Math.round(seconds * 1000),
        requestId: summary.requestId,
        errorType: message.response.statusCode >= 500 ? "HttpServerError" : "none",
      }) + "\n");
    } catch {
      // A closed log sink must not turn a completed response into a process crash.
    }
  });
};
