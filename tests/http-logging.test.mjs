import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const startServer = async (t, enabled, token) => {
  const moduleUrl = pathToFileURL(resolve('lib/http-observability.ts')).href;
  const metricsUrl = pathToFileURL(resolve('lib/http-metrics.ts')).href;
  const script = `
    import { createServer } from 'node:http';
    import { initializeHttpObservability } from ${JSON.stringify(moduleUrl)};
    import { getMetricsResponse } from ${JSON.stringify(metricsUrl)};
    initializeHttpObservability();
    initializeHttpObservability();
    createServer(async (req, res) => {
      if (req.url.split('?')[0] === '/api/metrics') {
        const result = await getMetricsResponse(new Request('http://127.0.0.1' + req.url, { headers: { Authorization: req.headers.authorization ?? '' } }));
        res.writeHead(result.status, Object.fromEntries(result.headers));
        res.end(await result.text());
        return;
      }
      res.statusCode = req.url.startsWith('/fail/') ? 503 : req.url.startsWith('/redirect') ? 307 : 200;
      if (res.statusCode === 307) res.setHeader('Location', '/');
      res.setHeader('X-App-Fixture', 'preserved');
      res.end('fixture response');
    }).listen(0, '127.0.0.1', function () { process.send({ port: this.address().port }); });
  `;
  const env = { ...process.env };
  if (enabled) env.OBSERVABILITY_HTTP_LOGS = 'true'; else delete env.OBSERVABILITY_HTTP_LOGS;
  if (token === undefined) delete env.METRICS_TOKEN; else env.METRICS_TOKEN = token;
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
  assert.equal((await fetch(disabled.origin + '/api/metrics')).status, 404);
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

test('metrics can run without JSON logging and scrape traffic does not change app statistics', { timeout: 10000 }, async (t) => {
  const server = await startServer(t, false, 'synthetic-metrics-token');
  for (const path of ['/sermons?token=private-query', '/fail/private-person']) {
    const response = await fetch(server.origin + path, { headers: { Cookie: 'private-cookie', 'X-Request-ID': 'private-caller-id', 'X-Forwarded-For': '192.0.2.9' } });
    assert.equal(response.status, path.startsWith('/fail/') ? 503 : 200);
    assert.equal(response.headers.get('x-request-id'), null, 'metrics alone must not enable response-ID logging');
    await response.text();
  }
  const scrape = () => fetch(server.origin + '/api/metrics', { headers: { Authorization: 'Bearer synthetic-metrics-token' } });
  const first = await scrape();
  assert.equal(first.status, 200);
  assert.match(first.headers.get('content-type'), /^text\/plain;.*version=0\.0\.4/);
  assert.equal(first.headers.get('cache-control'), 'no-store');
  const text = await first.text();
  assert.deepEqual([...text.matchAll(/^# TYPE (\w+) /gm)].map((match) => match[1]).sort(), ['legacy_website_http_requests_total', 'legacy_website_http_request_duration_seconds'].sort());
  const sample = (name, route, status) => text.split('\n').find((line) => line.startsWith(name + '{') && line.includes(`route="${route}"`) && line.includes('method="GET"') && line.includes(`status="${status}"`));
  assert.match(sample('legacy_website_http_requests_total', '/sermons', '200'), / 1$/);
  assert.match(sample('legacy_website_http_requests_total', 'other', '503'), / 1$/);
  assert.match(sample('legacy_website_http_request_duration_seconds_count', '/sermons', '200'), / 1$/);
  assert.match(text, /^# TYPE legacy_website_http_request_duration_seconds histogram$/m);
  assert.ok(!/private-|synthetic-metrics-token|requestId=|process_|nodejs_|192\.0\.2\./.test(text));
  assert.equal((await fetch(server.origin + '/api/metrics?token=synthetic-metrics-token')).status, 401);
  assert.equal(await (await scrape()).text(), text, 'successful and rejected scrapes must not count as app requests');
  assert.deepEqual(server.lines(), []);
});
