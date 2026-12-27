const privatePathPrefixes = [
  "/dashboard",
  "/protected",
  "/login",
  "/email-reset",
  "/password-reset",
  "/auth",
] as const;

export const isLegacyPrivatePath = (pathname: string): boolean =>
  privatePathPrefixes.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );

const readOnlyMethods = new Set(["GET", "HEAD", "OPTIONS"]);

export const isPublicReadOnlyMethod = (method?: string): boolean =>
  readOnlyMethods.has((method ?? "GET").toUpperCase());

export interface MiddlewareUrlLike {
  pathname: string;
  search: string;
}

export interface MiddlewareRequestLike {
  method?: string;
  nextUrl: {
    pathname: string;
    clone(): MiddlewareUrlLike;
  };
}

export const handleMiddlewareRequest = async <
  TRequest extends MiddlewareRequestLike,
  TResponse,
>(
  request: TRequest,
  deps: {
    publicSiteOnly: boolean;
    next: () => TResponse;
    redirect: (url: ReturnType<TRequest["nextUrl"]["clone"]>) => TResponse;
    methodNotAllowed: () => TResponse;
    updateSession: (request: TRequest) => Promise<TResponse>;
  },
): Promise<TResponse> => {
  const { pathname } = request.nextUrl;

  if (pathname === "/api/metrics") return deps.next();

  if (deps.publicSiteOnly) {
    if (!isPublicReadOnlyMethod(request.method)) {
      return deps.methodNotAllowed();
    }
    if (isLegacyPrivatePath(pathname)) {
      const redirectUrl = request.nextUrl.clone() as ReturnType<
        TRequest["nextUrl"]["clone"]
      >;
      redirectUrl.pathname = "/";
      redirectUrl.search = "";
      return deps.redirect(redirectUrl);
    }
    return deps.next();
  }

  return deps.updateSession(request);
};
