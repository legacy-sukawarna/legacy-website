import assert from "node:assert/strict";
import test from "node:test";
import { handleMiddlewareRequest, isLegacyPrivatePath } from "../lib/public-site-guard.ts";

const makeRequest = (pathWithQuery, method = "GET") => {
  const url = new URL(pathWithQuery, "https://sukawarna-legacy.web.id");
  return {
    method,
    nextUrl: {
      pathname: url.pathname,
      clone() {
        return { pathname: url.pathname, search: url.search };
      },
    },
  };
};

test("isLegacyPrivatePath blocks /auth/unauthorized and all legacy private routes without over-matching", () => {
  for (const blocked of [
    "/dashboard",
    "/dashboard/users",
    "/protected",
    "/login",
    "/email-reset",
    "/password-reset",
    "/auth",
    "/auth/callback",
    "/auth/confirm",
    "/auth/unauthorized",
    "/auth/anything-else",
  ]) {
    assert.equal(isLegacyPrivatePath(blocked), true, `expected ${blocked} to be blocked`);
  }

  for (const allowed of [
    "/",
    "/sermons",
    "/blog",
    "/blog/series/story",
    "/yearly-verse",
    "/api/youtube",
    "/author",
    "/dashboarding",
  ]) {
    assert.equal(isLegacyPrivatePath(allowed), false, `expected ${allowed} to be allowed`);
  }
});

test("public-only middleware short-circuits without calling updateSession", async () => {
  let updateSessionCalls = 0;
  const updateSession = async () => {
    updateSessionCalls += 1;
    return { type: "session" };
  };

  const publicResult = await handleMiddlewareRequest(makeRequest("/sermons"), {
    publicSiteOnly: true,
    next: () => ({ type: "next" }),
    redirect: (url) => ({ type: "redirect", url }),
    methodNotAllowed: () => ({ type: "405" }),
    updateSession,
  });
  assert.deepEqual(publicResult, { type: "next" });
  assert.equal(updateSessionCalls, 0);

  const blockedAuthResult = await handleMiddlewareRequest(
    makeRequest("/auth/unauthorized?reason=forbidden"),
    {
      publicSiteOnly: true,
      next: () => ({ type: "next" }),
      redirect: (url) => ({ type: "redirect", url }),
      methodNotAllowed: () => ({ type: "405" }),
      updateSession,
    },
  );
  assert.deepEqual(blockedAuthResult, {
    type: "redirect",
    url: { pathname: "/", search: "" },
  });
  assert.equal(updateSessionCalls, 0);
});

test("public-only middleware rejects non-read-only methods with 405 before Next server actions run", async () => {
  let updateSessionCalls = 0;
  const updateSession = async () => {
    updateSessionCalls += 1;
    return { type: "session" };
  };
  const deps = {
    publicSiteOnly: true,
    next: () => ({ type: "next" }),
    redirect: (url) => ({ type: "redirect", url }),
    methodNotAllowed: () => ({ type: "405" }),
    updateSession,
  };

  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    const result = await handleMiddlewareRequest(makeRequest("/", method), deps);
    assert.deepEqual(result, { type: "405" }, `expected ${method} / to return 405`);
  }

  for (const method of ["GET", "HEAD", "OPTIONS"]) {
    const result = await handleMiddlewareRequest(makeRequest("/", method), deps);
    assert.deepEqual(result, { type: "next" }, `expected ${method} / to be allowed`);
  }
  assert.equal(updateSessionCalls, 0);
});

test("middleware delegates to updateSession when public-only mode is disabled and always bypasses /api/metrics", async () => {
  let updateSessionCalls = 0;
  const updateSession = async () => {
    updateSessionCalls += 1;
    return { type: "session" };
  };

  const metricsPublic = await handleMiddlewareRequest(makeRequest("/api/metrics"), {
    publicSiteOnly: true,
    next: () => ({ type: "next" }),
    redirect: (url) => ({ type: "redirect", url }),
    methodNotAllowed: () => ({ type: "405" }),
    updateSession,
  });
  assert.deepEqual(metricsPublic, { type: "next" });

  const metricsFull = await handleMiddlewareRequest(makeRequest("/api/metrics"), {
    publicSiteOnly: false,
    next: () => ({ type: "next" }),
    redirect: (url) => ({ type: "redirect", url }),
    methodNotAllowed: () => ({ type: "405" }),
    updateSession,
  });
  assert.deepEqual(metricsFull, { type: "next" });
  assert.equal(updateSessionCalls, 0);

  const dashboardFull = await handleMiddlewareRequest(makeRequest("/dashboard", "POST"), {
    publicSiteOnly: false,
    next: () => ({ type: "next" }),
    redirect: (url) => ({ type: "redirect", url }),
    methodNotAllowed: () => ({ type: "405" }),
    updateSession,
  });
  assert.deepEqual(dashboardFull, { type: "session" });
  assert.equal(updateSessionCalls, 1);
});
