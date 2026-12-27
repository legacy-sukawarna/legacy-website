import type * as Sentry from "@sentry/browser";

const MAX_FRAMES = 50;
const DIGEST = /^[0-9]{1,16}$/;
const ERROR_TYPE_RE = /^[A-Za-z_$][A-Za-z0-9_$.]{0,63}$/;
const FUNCTION_NAME_RE = /^[A-Za-z0-9_$.<>:/-]{1,120}$/;
const RELEASE_RE = /^(?:[0-9a-f]{7,40}|v?\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?)$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NOISE_FETCH_RE = /^(?:Load failed|Failed to fetch|NetworkError when attempting to fetch resource\.?|cancelled)$/i;
const NOISE_ABORT_RE = /The operation was aborted|signal is aborted/i;
const NOISE_RESIZE_RE = /^ResizeObserver loop/i;
const EXTENSION_RE =
  /^(?:~\/|app:\/\/\/)?(?:chrome-extension|moz-extension|safari-web-extension|safari-extension|iabjs):\/\//i;

const STRUCTURAL_PATTERNS: Array<{ re: RegExp; normalize?: string }> = [
  { re: /^Cannot read properties of (?:undefined|null) \(reading '[A-Za-z0-9_$]{1,40}'\)$/ },
  { re: /^Cannot set properties of (?:undefined|null) \(setting '[A-Za-z0-9_$]{1,40}'\)$/ },
  { re: /^[A-Za-z0-9_$.]{1,40} is not a function$/ },
  { re: /^[A-Za-z0-9_$.]{1,40} is not defined$/ },
  { re: /^Maximum call stack size exceeded$/ },
  { re: /^Failed to fetch dynamically imported module|Importing a module script failed/i, normalize: "CHUNK_LOAD_ERROR" },
  { re: /^Unexpected token\b|JSON\.parse/i, normalize: "JSON_PARSE_ERROR" },
];

const safeRelease = (value: unknown): string => {
  const s = typeof value === "string" ? value.trim() : "";
  return RELEASE_RE.test(s) ? s : "unknown";
};

const errorDigest = (error: unknown): string | undefined => {
  try {
    const value = typeof error === "object" && error !== null && "digest" in error ? error.digest : undefined;
    return typeof value === "string" && DIGEST.test(value) ? value : undefined;
  } catch {
    return undefined;
  }
};

const sanitizeAssetPath = (raw?: string): string | undefined => {
  if (!raw) return undefined;
  const cleaned = raw.split(/[?#]/)[0].trim();
  if (!cleaned || EXTENSION_RE.test(cleaned)) return undefined;
  if (cleaned.startsWith("~/")) return cleaned.length <= 180 ? cleaned : undefined;
  try {
    if (/^https?:\/\//i.test(cleaned)) {
      const pathname = new URL(cleaned).pathname.replace(/^\/+/, "");
      return pathname && pathname.length <= 178 ? `~/${pathname}` : undefined;
    }
  } catch {
    return undefined;
  }
  const rel = cleaned.replace(/^\/+/, "");
  return rel && rel.length <= 178 ? `~/${rel}` : undefined;
};

const parseBrowser = (ua: string): string => {
  for (const [family, re] of [
    ["Edge", /Edg(?:A|iOS)?\/(\d+)/],
    ["Chrome", /(?:Chrome|CriOS)\/(\d+)/],
    ["Firefox", /(?:Firefox|FxiOS)\/(\d+)/],
    ["Safari", /Version\/(\d+).*Safari\//],
  ] as const) {
    const m = ua.match(re);
    if (m) return `${family} ${m[1]}`;
  }
  return "Other";
};

const parseOs = (ua: string): string => {
  const ios = ua.match(/(?:iPhone|iPad|iPod).*OS (\d+)/);
  if (ios) return `iOS ${ios[1]}`;
  const android = ua.match(/Android (\d+)/);
  if (android) return `Android ${android[1]}`;
  const mac = ua.match(/Mac OS X (\d+)/);
  if (mac) return `macOS ${mac[1]}`;
  const win = ua.match(/Windows NT (\d+)/);
  if (win) return `Windows ${win[1]}`;
  if (/Linux/i.test(ua)) return "Linux";
  return "Other";
};

const shouldDropNoise = (event: Sentry.ErrorEvent): boolean => {
  const values = event.exception?.values ?? [];
  for (const ex of values) {
    const type = (ex.type ?? "").trim();
    const val = (ex.value ?? "").trim();
    if (type === "TypeError" && NOISE_FETCH_RE.test(val)) return true;
    if (type === "AbortError" || NOISE_ABORT_RE.test(val)) return true;
    if (NOISE_RESIZE_RE.test(val)) return true;
  }
  const allFrames = values.flatMap((ex) => ex.stacktrace?.frames ?? []);
  return allFrames.length > 0 && allFrames.every((f) => EXTENSION_RE.test(f.abs_path ?? f.filename ?? ""));
};

const sanitizeErrorEvent = (event: Sentry.ErrorEvent): Sentry.ErrorEvent | null => {
  if (shouldDropNoise(event)) return null;
  const digest = event.tags?.error_digest;
  const rawMech = String(event.tags?.mechanism ?? "manual");
  const mechanism = rawMech === "onerror" || rawMech === "unhandledrejection" ? rawMech : "manual";

  const sanitizedValues = event.exception?.values?.map((ex) => {
    const frames = (ex.stacktrace?.frames ?? []).slice(-MAX_FRAMES).map((frame) => {
      const path = sanitizeAssetPath(frame.abs_path ?? frame.filename);
      return {
        filename: path,
        abs_path: path,
        function: FUNCTION_NAME_RE.test(frame.function ?? "") ? frame.function : undefined,
        lineno: typeof frame.lineno === "number" && Number.isFinite(frame.lineno) ? frame.lineno : undefined,
        colno: typeof frame.colno === "number" && Number.isFinite(frame.colno) ? frame.colno : undefined,
        in_app: typeof frame.in_app === "boolean" ? frame.in_app : Boolean(path),
      };
    });
    const safeType = ERROR_TYPE_RE.test(ex.type ?? "") ? (ex.type as string) : "Error";
    const top = [...frames].reverse().find((f) => f.filename);
    const base = top?.filename?.split("/").pop();
    const loc = base ? (typeof top?.lineno === "number" ? `${base}:${top.lineno}` : base) : undefined;
    const rawVal = typeof ex.value === "string" ? ex.value.trim() : "";
    let value = loc ? `${safeType} at ${loc}` : safeType;
    for (const { re, normalize } of STRUCTURAL_PATTERNS) {
      if (re.test(rawVal)) {
        const msg = normalize ?? rawVal;
        value = loc ? `${msg} at ${loc}` : msg;
        break;
      }
    }
    return {
      type: safeType,
      value,
      mechanism: { type: mechanism, handled: false },
      ...(frames.length > 0 ? { stacktrace: { frames } } : {}),
    };
  });

  const debugImages = (event.debug_meta?.images ?? [])
    .filter((img): img is { type: "sourcemap"; debug_id: string; code_file: string } => {
      if (img.type !== "sourcemap" || !("debug_id" in img) || !("code_file" in img)) return false;
      return typeof img.debug_id === "string" && UUID_RE.test(img.debug_id) && Boolean(sanitizeAssetPath(String(img.code_file)));
    })
    .map((img) => ({
      type: "sourcemap" as const,
      debug_id: img.debug_id.toLowerCase(),
      code_file: sanitizeAssetPath(img.code_file)!,
    }));

  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  return {
    type: undefined,
    event_id: event.event_id,
    timestamp: event.timestamp,
    platform: "javascript",
    level: "error",
    release: safeRelease(event.release ?? process.env.NEXT_PUBLIC_BUILD_REVISION),
    environment: event.environment === "production" ? "production" : "development",
    exception: {
      values: sanitizedValues?.length
        ? sanitizedValues
        : [{ type: "UnhandledApplicationError", value: "UnhandledApplicationError" }],
    },
    ...(debugImages.length > 0 ? { debug_meta: { images: debugImages } } : {}),
    tags: {
      component: "frontend",
      mechanism,
      browser: parseBrowser(ua),
      os: parseOs(ua),
      ...(typeof digest === "string" && DIGEST.test(digest) ? { error_digest: digest } : {}),
    },
  };
};

export const initializeClientErrorTracking = (): void => {
  const dsn = process.env.NEXT_PUBLIC_SENTRY_DSN?.trim();
  if (!dsn) return;
  const clientReady = import("@sentry/browser").then((Sentry) => Sentry.init({
    dsn,
    release: safeRelease(process.env.NEXT_PUBLIC_BUILD_REVISION),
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
  const report = (error: unknown, mechanism: "onerror" | "unhandledrejection"): void => {
    const digest = errorDigest(error);
    void clientReady.then((client) => {
      if (!client) return;
      import("@sentry/browser").then((Sentry) => {
        const scope = new Sentry.Scope();
        scope.setTag("mechanism", mechanism);
        if (digest) scope.setTag("error_digest", digest);
        client.captureException(error instanceof Error ? error : new Error("Client error"), undefined, scope);
      }).catch(() => undefined);
    }).catch(() => undefined);
  };
  window.addEventListener("error", (event) => report(event.error, "onerror"));
  window.addEventListener("unhandledrejection", (event) => report(event.reason, "unhandledrejection"));
};
