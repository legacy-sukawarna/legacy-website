import assert from "node:assert/strict";
import test from "node:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createAppFixture, waitUntil } from "./next-app-fixture.mjs";

const assertPrivate = ({ body, event }) => {
  assert.doesNotMatch(body, /PRIVATE_|private-query|private-cookie|private-auth/);
  assert.ok(event.exception.values.length >= 1);
  assert.ok(event.exception.values[0].stacktrace?.frames?.length > 0);
  assert.notEqual(event.exception.values[0].value, "Unhandled application error");
  assert.equal(event.tags.component, "public-site-server");
  for (const field of ["request", "user", "contexts", "extra", "breadcrumbs", "message"]) assert.equal(event[field], undefined);
};

test("actual Next render/process failures report privately while preserving native process behavior", { timeout: 180000 }, async (t) => {
  const app = await createAppFixture(t);
  await app.build(false);
  await app.start(true);
  assert.equal((await fetch(app.base + "/")).status, 200);
  app.clear();
  const response = await fetch(app.base + "/?obsfail=server&token=private-query", { headers: { Cookie: "private-cookie", Authorization: "Bearer private-auth" } });
  assert.equal(response.status, 500);
  const body = await response.text();
  await waitUntil(async () => app.events().length >= 1);
  assert.equal(app.events().length, 1);
  assertPrivate(app.events()[0]);
  const digest = app.events()[0].event.tags.error_digest;
  assert.match(digest, /^[0-9]{1,16}$/);
  assert.ok(body.includes(digest), "The native HTTP error and SDK event must share Next's public digest");
  assert.doesNotMatch(body, /PRIVATE_OBSERVABILITY_SERVER_FAILURE/);
  const proof = [{ scenario: "server-render", receipts: 1, status: 500, digestCorrelated: true }];
  for (const command of ["throw", "reject"]) {
    app.clear(); app.trigger(command);
    await waitUntil(async () => app.events().length >= 1);
    assert.equal(app.events().length, 1); assertPrivate(app.events()[0]);
    assert.equal(app.alive(), true);
    assert.equal((await fetch(app.base + "/")).status, 200);
    proof.push({ scenario: command, receipts: 1, alive: true, subsequentHealth: 200 });
  }
  app.clear();
  assert.equal((await fetch(app.base + "/api/metrics")).status, 404);
  await new Promise((done) => setTimeout(done, 100));
  assert.equal(app.events().length, 0, "Disabled protected metrics should remain a quiet 404");
  await writeFile(join(app.outputs, "server-proof.json"), JSON.stringify(proof, null, 2) + "\n");
  console.log("PASS actual Website Next: render/native digest, throw/rejection preserve live200, protected metrics remains quiet404");
});
