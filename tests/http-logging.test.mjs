import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const startServer = async (t, enabled) => {
  const moduleUrl = pathToFileURL(resolve('lib/http-logging.ts')).href;
  const script = `
    import { createServer } from 'node:http';
    import { initializeHttpLogging } from ${JSON.stringify(moduleUrl)};
    initializeHttpLogging();
    initializeHttpLogging();
    createServer((req, res) => {
      res.statusCode = req.url.startsWith('/fail/') ? 503 : req.url.startsWith('/redirect') ? 307 : 200;
      if (res.statusCode === 307) res.setHeader('Location', '/');
      res.setHeader('X-App-Fixture', 'preserved');
      res.end('fixture response');
    }).listen(0, '127.0.0.1', function () { process.send({ port: this.address().port }); });
  `;
  const env = { ...process.env };
  if (enabled) env.OBSERVABILITY_HTTP_LOGS = 'true'; else delete env.OBSERVABILITY_HTTP_LOGS;
  const child = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script], {
    env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { child.kill('SIGTERM'); await once(child, 'exit'); }
  });
  const { port } = await Promise.race([
    once(child, 'message').then(([message]) => message),
    once(child, 'exit').then(() => { throw new Error('fixture exited: ' + stderr); }),
  ]);
  return {
    origin: `http://127.0.0.1:${port}`,
    lines: () => stdout.trim() ? stdout.trim().split('\n').map((line) => JSON.parse(line)) : [],
    closeOutput: async () => {
      const closed = once(child.stdout, 'close');
      child.stdout.destroy();
      await closed;
    },
  };
};

test('opt-in HTTP summaries preserve responses and bound all caller-controlled fields', { timeout: 10000 }, async (t) => {
  const disabled = await startServer(t, false);
  const untouched = await fetch(disabled.origin + '/icon.png');
  assert.equal(untouched.status, 200);
  assert.equal(untouched.headers.get('x-request-id'), null);
  await untouched.text();
  assert.deepEqual(disabled.lines(), []);

  const enabled = await startServer(t, true);
  const expected = [
    ['/icon.png?token=private-query', 'HEAD', '/icon.png', 'HEAD', 200],
    ['/sermons?token=private-query', 'GET', '/sermons', 'GET', 200],
    ['/blog/private-package/private-post?token=private-query', 'POST', '/blog/[packageSlug]/[postSlug]', 'POST', 200],
    ['/dashboard/private-person?token=private-query', 'PROPFIND', 'other', 'OTHER', 200],
    ['/fail/private-person?token=private-query', 'GET', 'other', 'GET', 503],
    ['/redirect?token=private-query', 'GET', 'other', 'GET', 307],
    ['/_next/static/private-asset.js?token=private-query', 'GET', '/_next/static/*', 'GET', 200],
  ];
  const ids = [];
  for (const [path, method, , , status] of expected) {
    const response = await fetch(enabled.origin + path, {
      method, redirect: 'manual',
      headers: { Cookie: 'private-cookie', Authorization: 'Bearer private-auth', 'X-Forwarded-For': '192.0.2.9', 'X-Request-ID': 'private-caller-id' },
      ...(method === 'POST' ? { body: 'private-body' } : {}),
    });
    assert.equal(response.status, status);
    assert.equal(response.headers.get('x-app-fixture'), 'preserved');
    assert.equal(await response.text(), method === 'HEAD' ? '' : 'fixture response');
    const id = response.headers.get('x-request-id');
    assert.match(id, uuid);
    ids.push(id);
  }
  for (let attempt = 0; attempt < 100 && enabled.lines().length < expected.length; attempt++) {
    await new Promise((done) => setTimeout(done, 10));
  }
  const lines = enabled.lines();
  assert.equal(lines.length, expected.length, 'repeat initialization must not duplicate summaries');
  assert.equal(new Set(ids).size, expected.length);
  for (const [index, [, , route, method, status]] of expected.entries()) {
    const matches = lines.filter((line) => line.requestId === ids[index]);
    assert.equal(matches.length, 1);
    const line = matches[0];
    assert.deepEqual(Object.keys(line).sort(), ['schema', 'event', 'route', 'method', 'status', 'durationMs', 'requestId', 'errorType'].sort());
    assert.equal(line.schema, 'personal.observability.v1');
    assert.equal(line.event, 'http_request');
    assert.equal(line.route, route);
    assert.equal(line.method, method);
    assert.equal(line.status, status);
    assert.equal(line.errorType, status >= 500 ? 'HttpServerError' : 'none');
    assert.ok(Number.isFinite(line.durationMs) && line.durationMs >= 0);
  }
  assert.ok(!JSON.stringify(lines).includes('private-'));
  assert.ok(!JSON.stringify(lines).includes('192.0.2.9'));
});

test('a closed stdout sink does not crash the server or replace subsequent responses', { timeout: 10000 }, async (t) => {
  const { origin, closeOutput } = await startServer(t, true);
  await closeOutput();
  for (const path of ['/icon.png', '/sermons']) {
    const response = await fetch(origin + path);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('x-request-id'), uuid);
    assert.equal(await response.text(), 'fixture response');
  }
});
