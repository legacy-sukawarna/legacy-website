import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import * as Sentry from '@sentry/node';
import { initializeErrorTracking, reportServerError, sanitizeErrorEvent } from '../lib/error-tracking.ts';

const VALID_UUID = '550e8400-e29b-41d4-a716-446655440000';

test('events preserve sanitized stack frames and bounded v2 fields while stripping PII', () => {
  const pgErr = Object.assign(new Error('private-message'), { code: '23505' });
  const event = sanitizeErrorEvent(
    {
      environment: 'production',
      release: '35231d0',
      exception: {
        values: [
          {
            type: 'Error',
            value: 'private-message',
            stacktrace: {
              frames: [
                {
                  filename: '/Users/ken/app/lib/sermons.ts?token=private-query',
                  function: 'loadSermons',
                  lineno: 42,
                  colno: 7,
                  in_app: true,
                  vars: { secret: 'private-var' },
                  context_line: 'const x = "private-src";',
                },
              ],
            },
          },
        ],
      },
      user: { email: 'private-email' },
      request: { url: 'private-url' },
      breadcrumbs: [{ message: 'private-breadcrumb' }],
      extra: { value: 'private-extra' },
      contexts: { private: { value: 'private-context' } },
      tags: {
        private: 'private-tag',
        mechanism: 'http_handler',
        request_id: VALID_UUID,
        route: '/blog/[packageSlug]',
        method: 'GET',
      },
      server_name: 'private-host',
    },
    { originalException: pgErr },
  );
  assert.equal(event.release, '35231d0');
  assert.equal(event.exception.values[0].type, 'Error');
  assert.equal(event.exception.values[0].value, 'PG_23505 at sermons.ts:42');
  assert.deepEqual(event.exception.values[0].stacktrace.frames, [
    { filename: 'lib/sermons.ts', function: 'loadSermons', lineno: 42, colno: 7, in_app: true },
  ]);
  assert.deepEqual(event.tags, {
    component: 'public-site-server',
    mechanism: 'http_handler',
    request_id: VALID_UUID,
    route: '/blog/[packageSlug]',
    method: 'GET',
    error_code: 'PG_23505',
  });
  assert.ok(!JSON.stringify(event).includes('private-'));
  for (const key of ['request', 'user', 'breadcrumbs', 'extra', 'contexts', 'server_name']) {
    assert.equal(event[key], undefined);
  }
});

test('unset DSN is disabled and enabled SDK delivers exactly one sanitized event with real stack trace', async (t) => {
  const previousDsn = process.env.SENTRY_DSN;
  const previousEnvironment = process.env.NODE_ENV;
  const previousCommit = process.env.DEPLOY_COMMIT;
  const envelopes = [];
  const collector = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => { envelopes.push(Buffer.concat(chunks).toString()); res.end('{}'); });
  });
  t.after(async () => {
    await Sentry.close(2000);
    collector.closeAllConnections();
    await new Promise((resolve) => collector.close(resolve));
    if (previousDsn === undefined) delete process.env.SENTRY_DSN; else process.env.SENTRY_DSN = previousDsn;
    if (previousEnvironment === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previousEnvironment;
    if (previousCommit === undefined) delete process.env.DEPLOY_COMMIT; else process.env.DEPLOY_COMMIT = previousCommit;
  });
  process.env.SENTRY_DSN = ' ';
  initializeErrorTracking();
  await reportServerError(new Error('private-disabled'));
  assert.equal(Sentry.getClient(), undefined);
  await new Promise((resolve) => collector.listen(0, '127.0.0.1', resolve));
  const address = collector.address();
  assert.ok(address && typeof address !== 'string');
  process.env.SENTRY_DSN = `http://synthetic@127.0.0.1:${address.port}/1`;
  process.env.NODE_ENV = 'production';
  process.env.DEPLOY_COMMIT = '35231d0';
  initializeErrorTracking();
  Sentry.setUser({ email: 'private-email' });
  Sentry.setTag('private-tag', 'private-value');
  Sentry.addBreadcrumb({ message: 'private-breadcrumb' });
  await reportServerError(new TypeError('private-boom'), {
    requestId: VALID_UUID,
    route: '/sermons',
    method: 'GET',
    mechanism: 'http_handler',
  });
  assert.equal(envelopes.length, 1);
  assert.ok(!envelopes[0].includes('private-'));
  const event = JSON.parse(envelopes[0].trim().split('\n').at(-1));
  assert.equal(event.environment, 'production');
  assert.equal(event.release, '35231d0');
  assert.deepEqual(event.tags, {
    component: 'public-site-server',
    mechanism: 'http_handler',
    request_id: VALID_UUID,
    route: '/sermons',
    method: 'GET',
  });
  assert.equal(event.exception.values[0].type, 'TypeError');
  assert.match(event.exception.values[0].value, /^TypeError at /);
  assert.ok(event.exception.values[0].stacktrace.frames.length > 0);
  for (const key of ['request', 'user', 'breadcrumbs', 'extra', 'contexts', 'server_name']) {
    assert.equal(event[key], undefined);
  }
});
