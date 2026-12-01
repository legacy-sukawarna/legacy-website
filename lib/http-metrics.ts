import { createHash, timingSafeEqual } from "node:crypto";
import { Counter, Histogram, Registry } from "@prometheus-io/client";

const createHttpMetrics = () => {
  const registry = new Registry();
  const labelNames = ["method", "route", "status"] as const;
  const requests = new Counter({
    name: "legacy_website_http_requests_total",
    help: "Completed public-site HTTP requests, excluding scrapes.",
    labelNames,
    registers: [registry],
  });
  const duration = new Histogram({
    name: "legacy_website_http_request_duration_seconds",
    help: "Public-site HTTP response duration in seconds, excluding scrapes.",
    labelNames,
    buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
    registers: [registry],
  });
  return { registry, requests, duration };
};

declare global {
  var legacyWebsiteHttpMetrics: ReturnType<typeof createHttpMetrics> | undefined;
}

// Instrumentation and route handlers are separate Next bundles in the same process.
const metrics = () => globalThis.legacyWebsiteHttpMetrics ??= createHttpMetrics();

export const recordHttpMetrics = (route: string, method: string, status: number, seconds: number) => {
  const { requests, duration } = metrics();
  const labels = { route, method, status: status >= 100 && status < 600 ? String(status) : "other" };
  requests.inc(labels);
  duration.observe(labels, seconds);
};

export const getMetricsResponse = async (request: Request): Promise<Response> => {
  const token = process.env.METRICS_TOKEN?.trim();
  if (!token) return new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });
  const expected = createHash("sha256").update(`Bearer ${token}`).digest();
  const supplied = createHash("sha256").update(request.headers.get("Authorization") ?? "").digest();
  if (!timingSafeEqual(expected, supplied)) {
    return new Response("Unauthorized", { status: 401, headers: { "Cache-Control": "no-store", "WWW-Authenticate": "Bearer" } });
  }
  const { registry } = metrics();
  return new Response(await registry.metrics(), {
    headers: { "Cache-Control": "no-store", "Content-Type": registry.contentType },
  });
};
