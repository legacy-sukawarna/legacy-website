import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, copyFile, writeFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { once } from 'node:events';

const listen = async (server) => {
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return address.port;
};

test('production Next hook reports a failed route without changing its HTTP response', { timeout: 120000 }, async (t) => {
  const root = resolve('.');
  const fixture = await mkdtemp(join(tmpdir(), 'legacy-next-error-hook-'));
  const envelopes = [];
  const collector = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => { envelopes.push(Buffer.concat(chunks).toString()); res.end('{}'); });
  });
  let child;
  t.after(async () => {
    if (child && child.exitCode === null) { child.kill('SIGTERM'); await once(child, 'exit'); }
    collector.closeAllConnections();
    await new Promise((done) => collector.close(done));
    await rm(fixture, { recursive: true, force: true });
  });
  const collectorPort = await listen(collector);
  const reservation = createServer();
  const port = await listen(reservation);
  await new Promise((done) => reservation.close(done));
  await mkdir(join(fixture, 'lib'));
  await mkdir(join(fixture, 'app', 'api', 'failure'), { recursive: true });
  await symlink(join(root, 'node_modules'), join(fixture, 'node_modules'), 'dir');
  for (const file of ['instrumentation.ts', 'tsconfig.json', 'middleware.ts', 'lib/error-tracking.ts', 'lib/http-observability.ts', 'lib/http-metrics.ts', 'lib/public-site-guard.ts', 'lib/database.types.ts', 'lib/supabase/middleware.ts', 'lib/supabase/key.ts', 'app/api/metrics/route.ts']) {
    await mkdir(dirname(join(fixture, file)), { recursive: true });
    await copyFile(join(root, file), join(fixture, file));
  }
  await writeFile(join(fixture, 'package.json'), JSON.stringify({ private: true, dependencies: { next: '15.5.29', react: '18.2.0', 'react-dom': '18.2.0' } }));
  await writeFile(join(fixture, 'next.config.js'), 'module.exports = { experimental: { cpus: 1 } };');
  await writeFile(join(fixture, 'app', 'layout.js'), 'export default function Layout({children}) { return <html><body>{children}</body></html>; }');
  await copyFile(join(root, 'app', 'icon.png'), join(fixture, 'app', 'icon.png'));
  await writeFile(join(fixture, 'app', 'page.js'), 'export default function Page() { return <p>fixture ready</p>; }');
  await writeFile(join(fixture, 'app', 'api', 'failure', 'route.js'), "export const dynamic = 'force-dynamic'; export async function POST() { throw new Error('private-original-error'); }");
  const env = { ...process.env, NODE_ENV: 'production', NEXT_TELEMETRY_DISABLED: '1', SENTRY_DSN: '' };
  const cli = join(root, 'node_modules', 'next', 'dist', 'bin', 'next');
  execFileSync(process.execPath, [cli, 'build'], { cwd: fixture, env, stdio: 'pipe', timeout: 90000 });
  child = spawn(process.execPath, [cli, 'start', '--hostname', '127.0.0.1', '--port', String(port)], {
    cwd: fixture, env: { ...env, OBSERVABILITY_HTTP_LOGS: 'true', METRICS_TOKEN: 'synthetic-metrics-token', SENTRY_DSN: `http://synthetic@127.0.0.1:${collectorPort}/1` }, stdio: 'pipe',
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.resume();
  const origin = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 100 && !output.includes('Ready in '); attempt++) {
    if (child.exitCode !== null) break;
    await new Promise((done) => setTimeout(done, 100));
  }
  assert.ok(output.includes('Ready in '), 'Next must finish instrumentation registration before request checks');
  let healthy = false;
  let firstRequestId;
  for (let attempt = 0; attempt < 80; attempt++) {
    try {
      const probe = await fetch(origin);
      await probe.text();
      if (probe.status === 200) { healthy = true; firstRequestId = probe.headers.get('x-request-id'); break; }
    } catch {}
    if (child.exitCode !== null) break;
    await new Promise((done) => setTimeout(done, 100));
  }
  assert.ok(healthy, 'fixture must become ready');
  assert.match(firstRequestId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(envelopes.length, 0);
  const health = await fetch(origin + '/icon.png?token=private-query', { method: 'HEAD', headers: { 'X-Request-ID': 'private-caller-id' } });
  assert.equal(health.status, 200);
  assert.ok(health.headers.get('content-type')?.startsWith('image/png'));
  assert.match(health.headers.get('x-request-id'), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  const response = await fetch(origin + '/api/failure?token=private-query', {
    method: 'POST', headers: { Cookie: 'private-cookie', Authorization: 'Bearer private-auth', 'X-Request-ID': 'private-caller-id', 'X-Forwarded-For': '192.0.2.9' }, body: 'private-body',
  });
  assert.equal(response.status, 500);
  assert.match(response.headers.get('x-request-id') ?? '', /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  await response.text();
  const recovered = await fetch(origin);
  assert.equal(recovered.status, 200);
  assert.match(recovered.headers.get('x-request-id'), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(recovered.headers.get('x-request-id'), firstRequestId, 'cached page responses need independent request IDs');
  await recovered.text();
  const missing = await fetch(origin + '/private-missing?token=private-query');
  assert.equal(missing.status, 404);
  await missing.text();
  const summaries = () => output.split('\n').filter((line) => line.startsWith('{')).map((line) => JSON.parse(line));
  for (let attempt = 0; attempt < 100 && !summaries().some((entry) => entry.requestId === missing.headers.get('x-request-id')); attempt++) {
    await new Promise((done) => setTimeout(done, 10));
  }
  for (const [result, status, errorType, route] of [[health, 200, 'none', '/icon.png'], [response, 500, 'HttpServerError', 'other'], [missing, 404, 'none', 'other']]) {
    const matches = summaries().filter((entry) => entry.requestId === result.headers.get('x-request-id'));
    assert.equal(matches.length, 1);
    assert.equal(matches[0].status, status);
    assert.equal(matches[0].route, route);
    assert.equal(matches[0].errorType, errorType);
  }
  assert.ok(!JSON.stringify(summaries()).includes('private-'));
  const metricsResponse = await fetch(origin + '/api/metrics', { headers: { Authorization: 'Bearer synthetic-metrics-token' } });
  assert.equal(metricsResponse.status, 200, 'configured metrics must be available to an authorized scraper');
  assert.match(metricsResponse.headers.get('content-type'), /^text\/plain;.*version=0\.0\.4/);
  assert.equal(metricsResponse.headers.get('cache-control'), 'no-store');
  const metricsText = await metricsResponse.text();
  const samples = metricsText.split('\n');
  const hasSample = (name, route, method, status) => samples.some((line) => line.startsWith(name + '{') && line.includes(`route="${route}"`) && line.includes(`method="${method}"`) && line.includes(`status="${status}"`) && line.endsWith(' 1'));
  assert.ok(hasSample('legacy_website_http_requests_total', '/icon.png', 'HEAD', '200'), 'instrumentation and route bundles must share the actual health observation');
  assert.ok(hasSample('legacy_website_http_requests_total', 'other', 'POST', '500'));
  assert.ok(hasSample('legacy_website_http_request_duration_seconds_count', 'other', 'GET', '404'));
  assert.ok(!/private-|synthetic-metrics-token|requestId=|process_|nodejs_|192\.0\.2\.9/.test(metricsText));
  for (const headers of [{}, { Authorization: 'Bearer wrong' }]) {
    const denied = await fetch(origin + '/api/metrics?token=synthetic-metrics-token', { headers });
    assert.equal(denied.status, 401);
    assert.equal(await denied.text(), 'Unauthorized');
  }
  assert.equal(await (await fetch(origin + '/api/metrics', { headers: { Authorization: 'Bearer synthetic-metrics-token' } })).text(), metricsText);
  assert.equal(envelopes.length, 1);
  assert.ok(!envelopes[0].includes('private-'));
  const event = JSON.parse(envelopes[0].trim().split('\n').at(-1));
  assert.equal(event.environment, 'production');
  assert.equal(event.exception.values[0].type, 'Error');
  assert.match(event.exception.values[0].value, /^Error at /);
  assert.ok(event.exception.values[0].stacktrace.frames.length > 0);
  assert.equal(event.tags.component, 'public-site-server');
  assert.equal(event.tags.mechanism, 'http_handler');
  assert.equal(event.tags.method, 'POST');
  assert.equal(event.tags.request_id, response.headers.get('x-request-id'));
  for (const key of ['request', 'user', 'breadcrumbs', 'extra', 'contexts', 'server_name']) assert.equal(event[key], undefined);
  collector.closeAllConnections();
  await new Promise((done) => collector.close(done));
  const unavailable = await fetch(origin + '/api/failure', { method: 'POST' });
  assert.equal(unavailable.status, 500, 'collector outage must preserve the application error response');
  assert.equal((await fetch(origin)).status, 200);
});
