import * as Sentry from "@sentry/node";

let client: Sentry.NodeClient | undefined;

const MAX_FRAMES = 50;
const ERROR_TYPE_RE = /^[A-Za-z_$][A-Za-z0-9_$.]{0,63}$/;
const FUNCTION_NAME_RE = /^[A-Za-z0-9_$.<>:/-]{1,120}$/;
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const RELEASE_RE = /^(?:[0-9a-f]{7,40}|v?\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?)$/i;
const ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{1,47}$/;
const DIGEST_RE = /^[0-9]{1,16}$/;
const ROUTE_RE = /^\/[A-Za-z0-9_/:.[\]*-]{0,120}$/;
const UNSAFE_ROUTE_SEGMENT_RE =
  /(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\/\d{4,}(?:\/|$)|@|\?|#)/i;
const ALLOWED_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "OTHER"]);
const ALLOWED_MECHANISMS = new Set(["http_handler", "uncaught_exception", "unhandled_rejection", "manual"]);

const KNOWN_NODE_CODES = new Set([
  "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN",
  "EPIPE", "EACCES", "ENOENT", "ERR_INVALID_URL", "ABORT_ERR",
]);

const STRUCTURAL_PATTERNS: Array<{ re: RegExp; normalize?: string }> = [
  { re: /^Cannot read properties of (?:undefined|null) \(reading '[A-Za-z0-9_$]{1,40}'\)$/ },
  { re: /^Cannot set properties of (?:undefined|null) \(setting '[A-Za-z0-9_$]{1,40}'\)$/ },
  { re: /^[A-Za-z0-9_$.]{1,40} is not a function$/ },
  { re: /^[A-Za-z0-9_$.]{1,40} is not defined$/ },
  { re: /^Cannot destructure property '[A-Za-z0-9_$]{1,40}' of '(?:undefined|null)'/ },
  { re: /^Maximum call stack size exceeded$/ },
  { re: /^Unexpected token\b|JSON\.parse/i, normalize: "JSON_PARSE_ERROR" },
];

const safeRelease = (value: unknown): string => {
  const s = typeof value === "string" ? value.trim() : "";
  return RELEASE_RE.test(s) ? s : "unknown";
};

const safeRoute = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const s = value.trim();
  if (s === "other" || s === "unmatched" || s === "non_http") return s;
  if (!ROUTE_RE.test(s) || UNSAFE_ROUTE_SEGMENT_RE.test(s)) return "other";
  return s;
};

const safeMethod = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const upper = value.trim().toUpperCase();
  return ALLOWED_METHODS.has(upper) ? upper : "OTHER";
};

const sanitizeFilename = (raw?: string): string | undefined => {
  if (!raw) return undefined;
  let cleaned = raw.split(/[?#]/)[0].replace(/^file:\/\//i, "").replace(/\\/g, "/");
  for (const marker of ["/node_modules/", "/.next/", "/dist/", "/lib/", "/src/", "/app/"]) {
    const idx = cleaned.lastIndexOf(marker);
    if (idx !== -1) {
      cleaned = cleaned.slice(idx + 1);
      break;
    }
  }
  cleaned = cleaned.replace(/^\/+/, "");
  if (/^(?:Users|home|var|tmp|opt|etc|root)\//i.test(cleaned)) {
    cleaned = cleaned.split("/").pop() ?? cleaned;
  }
  return cleaned && cleaned.length <= 180 ? cleaned : undefined;
};

const sanitizeFrame = (frame: Sentry.StackFrame): Sentry.StackFrame => {
  const filename = sanitizeFilename(frame.filename ?? frame.abs_path);
  return {
    filename,
    function: FUNCTION_NAME_RE.test(frame.function ?? "") ? frame.function : undefined,
    lineno: typeof frame.lineno === "number" && Number.isFinite(frame.lineno) ? frame.lineno : undefined,
    colno: typeof frame.colno === "number" && Number.isFinite(frame.colno) ? frame.colno : undefined,
    in_app: typeof frame.in_app === "boolean" ? frame.in_app : filename ? !filename.startsWith("node_modules/") : undefined,
  };
};

const extractErrorCode = (error: unknown, fallbackTag?: unknown): string | undefined => {
  if (typeof fallbackTag === "string" && ERROR_CODE_RE.test(fallbackTag)) return fallbackTag;
  if (!error || typeof error !== "object") return undefined;
  const rec = error as Record<string, unknown>;
  const rawCode = typeof rec.code === "string" ? rec.code.trim() : "";
  if (/^[0-9][0-9A-Z]{4}$/.test(rawCode)) return `PG_${rawCode}`;
  if (/^P\d{4}$/.test(rawCode)) return `PRISMA_${rawCode}`;
  if (KNOWN_NODE_CODES.has(rawCode) || ERROR_CODE_RE.test(rawCode)) return rawCode;
  if (rec.cause && rec.cause !== error) return extractErrorCode(rec.cause);
  return undefined;
};

const topFrameLocation = (frames: Sentry.StackFrame[]): string | undefined => {
  const ordered = [...frames].reverse();
  const best = ordered.find((f) => f.in_app && f.filename) ?? ordered.find((f) => f.filename);
  if (!best?.filename) return undefined;
  const base = best.filename.split("/").pop() ?? best.filename;
  return typeof best.lineno === "number" ? `${base}:${best.lineno}` : base;
};

const classifyErrorValue = (
  ex: Sentry.Exception,
  frames: Sentry.StackFrame[],
  errorCode?: string,
): string => {
  const safeType = ERROR_TYPE_RE.test(ex.type ?? "") ? (ex.type as string) : "Error";
  const loc = topFrameLocation(frames);
  if (errorCode) return loc ? `${errorCode} at ${loc}` : errorCode;
  const rawVal = typeof ex.value === "string" ? ex.value.trim() : "";
  for (const { re, normalize } of STRUCTURAL_PATTERNS) {
    if (re.test(rawVal)) {
      const msg = normalize ?? rawVal;
      return loc ? `${msg} at ${loc}` : msg;
    }
  }
  return loc ? `${safeType} at ${loc}` : safeType;
};

export const sanitizeErrorEvent = (
  event: Sentry.ErrorEvent,
  hint?: Sentry.EventHint,
): Sentry.ErrorEvent => {
  const errorCode = extractErrorCode(hint?.originalException, event.tags?.error_code);
  const rawMech = String(event.tags?.mechanism ?? event.exception?.values?.[0]?.mechanism?.type ?? "");
  const mechanism = ALLOWED_MECHANISMS.has(rawMech)
    ? rawMech
    : rawMech === "onuncaughtexception"
      ? "uncaught_exception"
      : rawMech === "onunhandledrejection"
        ? "unhandled_rejection"
        : "manual";

  const sanitizedValues = event.exception?.values?.map((ex) => {
    const frames = (ex.stacktrace?.frames ?? []).slice(-MAX_FRAMES).map(sanitizeFrame);
    const safeType = ERROR_TYPE_RE.test(ex.type ?? "") ? (ex.type as string) : "Error";
    return {
      type: safeType,
      value: classifyErrorValue(ex, frames, errorCode),
      mechanism: {
        type: mechanism,
        handled: ex.mechanism?.handled ?? mechanism === "http_handler",
      },
      ...(frames.length > 0 ? { stacktrace: { frames } } : {}),
    };
  });

  const tags: Record<string, string> = {
    component: "public-site-server",
    mechanism,
  };
  if (typeof event.tags?.error_digest === "string" && DIGEST_RE.test(event.tags.error_digest)) {
    tags.error_digest = event.tags.error_digest;
  }
  if (typeof event.tags?.request_id === "string" && UUID_V4_RE.test(event.tags.request_id)) {
    tags.request_id = event.tags.request_id;
  }
  const route = safeRoute(event.tags?.route);
  if (route) tags.route = route;
  const method = safeMethod(event.tags?.method);
  if (method) tags.method = method;
  if (errorCode) tags.error_code = errorCode;

  return {
    type: undefined,
    event_id: event.event_id,
    timestamp: event.timestamp,
    platform: "node",
    level: "error",
    release: safeRelease(event.release ?? process.env.DEPLOY_COMMIT ?? process.env.NEXT_PUBLIC_BUILD_REVISION),
    environment: event.environment === "production" ? "production" : "development",
    exception: {
      values: sanitizedValues?.length
        ? sanitizedValues
        : [{ type: "UnhandledApplicationError", value: "UnhandledApplicationError" }],
    },
    tags,
  };
};

export const initializeErrorTracking = () => {
  const dsn = process.env.SENTRY_DSN?.trim();
  if (!dsn || client) return;
  client = Sentry.init({
    dsn,
    release: safeRelease(process.env.DEPLOY_COMMIT ?? process.env.NEXT_PUBLIC_BUILD_REVISION),
    environment: process.env.NODE_ENV === "production" ? "production" : "development",
    defaultIntegrations: false,
    integrations: [Sentry.onUncaughtExceptionIntegration(), Sentry.onUnhandledRejectionIntegration({ mode: "none" })],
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
    },
  });
};

export interface ServerErrorContext {
  digest?: string;
  requestId?: string;
  route?: string;
  method?: string;
  mechanism?: "http_handler" | "manual";
}

export const reportServerError = async (
  errorOrDigest?: unknown,
  context?: ServerErrorContext,
) => {
  if (!client) return;
  const isLegacyDigestArg = typeof errorOrDigest === "string" && DIGEST_RE.test(errorOrDigest) && !context;
  const error = isLegacyDigestArg ? new Error("Server error") : errorOrDigest;
  const digest = isLegacyDigestArg ? errorOrDigest : context?.digest;

  try {
    const scope = new Sentry.Scope();
    scope.setTag("mechanism", context?.mechanism ?? "http_handler");
    if (digest) scope.setTag("error_digest", digest);
    if (context?.requestId) scope.setTag("request_id", context.requestId);
    if (context?.route) scope.setTag("route", context.route);
    if (context?.method) scope.setTag("method", context.method);

    if (error instanceof Error) {
      client.captureException(error, undefined, scope);
    } else {
      client.captureException(new Error("Server error"), undefined, scope);
    }
    await client.flush(2000);
  } catch {
    // Error reporting must not replace the application's error response.
  }
};
