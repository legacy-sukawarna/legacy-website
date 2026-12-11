import assert from "node:assert/strict";
import test from "node:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";
import { createAppFixture, waitUntil } from "./next-app-fixture.mjs";

const assertPrivate = ({ body, event }) => {
  assert.doesNotMatch(body, /PRIVATE_|private-query|synthetic-anon-key/);
  assert.ok(event.exception.values.length >= 1);
  assert.notEqual(event.exception.values[0].value, "Unhandled application error");
  assert.equal(event.tags.component, "frontend");
  assert.equal(event.environment, "production");
  assert.match(event.event_id, /^[0-9a-f]{32}$/);
  assert.equal(JSON.parse(body.split("\n")[0]).event_id, event.event_id);
  for (const field of ["request", "user", "contexts", "extra", "breadcrumbs", "message", "transaction"]) assert.equal(event[field], undefined);
};

test("actual Next application reports native render/global failures privately without changing fallback or disabled behavior", { timeout: 300000 }, async (t) => {
  const app = await createAppFixture(t, { browserContext: true });
  const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE });
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: "block" });
  await page.context().addCookies([{ name: "synthetic-session", value: "PRIVATE_COOKIE", domain: "127.0.0.1", path: "/", sameSite: "Lax" }]);
  let errors = [];
  let sdkPaths = [];
  let holdSdk = false;
  let blockSdk = false;
  let sdkRequests = 0;
  let held = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.hostname !== "127.0.0.1") return route.abort();
    if (sdkPaths.includes(url.pathname)) {
      sdkRequests++;
      if (blockSdk) return route.abort();
      if (holdSdk) { await new Promise((done) => held.push(done)); }
    }
    if (url.pathname === "/_next/image" || url.pathname.startsWith("/_vercel/")) return route.abort();
    if (url.origin === app.base && url.pathname.startsWith("/api/")) return route.fulfill({ status: 200, contentType: "application/json", body: '{"data":[],"count":0,"videos":[],"results":[]}' });
    return route.continue();
  });
  const proof = [];
  for (const enabled of [true, false]) {
    await app.build(enabled);
    sdkPaths = await app.sdkPaths();
    if (enabled) assert.ok(sdkPaths.length > 0, "The test must find the actual SDK asset before controlling its delivery");
    await app.start();
    for (const failure of ["client", "throw", "reject", "server"]) {
      app.clear(); errors = []; sdkRequests = 0; held = [];
      holdSdk = enabled && failure === "client";
      const response = await page.goto(`${app.base}/?obsfail=${failure}&token=private-query`, { waitUntil: "domcontentloaded" });
      assert.equal(response.status(), failure === "server" ? 500 : 200);
      if (failure === "throw" || failure === "reject") {
        await page.waitForFunction(() => document.documentElement.dataset.observabilityReady === "true");
        if (enabled) await page.evaluate(() => window.__obsPoison());
        await page.evaluate((kind) => { setTimeout(() => { if (kind === "throw") throw Error("PRIVATE_WINDOW_THROW"); void Promise.reject(Error("PRIVATE_WINDOW_REJECTION")); }, 0); }, failure);
      }
      await waitUntil(async () => errors.length >= 1);
      assert.equal(errors.length, 1);
      const fallback = await page.locator("body").innerText();
      if (failure === "client" || failure === "server") assert.match(fallback, /This page couldn.t load|Application error|Something went wrong/);
      else assert.equal(await page.locator("[data-observability-probe]").count(), 1);
      if (holdSdk) {
        assert.ok(held.length > 0, "The initial render failure must happen while the SDK download is delayed");
        assert.equal(app.events().length, 0);
        holdSdk = false; held.splice(0).forEach((done) => done());
      }
      if (enabled) await waitUntil(async () => app.events().length > 0);
      else await page.waitForTimeout(250);
      assert.equal(app.events().length, enabled ? 1 : 0);
      for (const event of app.events()) assertPrivate(event);
      for (const headers of app.transportHeaders) { assert.equal(headers.cookie, undefined); assert.equal(headers.authorization, undefined); assert.equal(headers.referer, undefined); }
      if (!enabled) assert.equal(sdkRequests, 0);
      if (enabled && failure === "server") {
        const digest = fallback.match(/(?:ERROR\s+|Digest:\s*)(\d+)/)?.[1];
        assert.ok(digest); assert.equal(app.events()[0].event.tags.error_digest, digest);
        await page.screenshot({ path: join(app.outputs, "native-server-fallback.png") });
      }
      proof.push({ enabled, failure, nativeErrors: errors.length, receipts: app.events().length, status: response.status() });
    }
    if (enabled) {
      app.clear(); errors = []; sdkRequests = 0; blockSdk = true;
      await page.goto(app.base, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => document.documentElement.dataset.observabilityReady === "true");
      assert.ok(sdkRequests > 0); assert.equal(app.events().length, 0);
      await page.locator("[data-observability-probe]").click();
      await waitUntil(async () => errors.length >= 1);
      await page.waitForTimeout(250);
      assert.equal(errors.length, 1); assert.equal(app.events().length, 0);
      proof.push({ enabled, failure: "sdk-download", nativeErrors: 1, receipts: 0, usableBeforeFailure: true });
      blockSdk = false;
    }
    await app.stop();
  }
  await writeFile(join(app.outputs, "browser-proof.json"), JSON.stringify(proof, null, 2) + "\n");
  console.log("PASS actual app: eight enabled/disabled error cases, early SDK delay, scope privacy, native digest correlation and SDK failure behavior");
});
