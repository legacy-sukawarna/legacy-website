import assert from 'node:assert/strict';
import test from 'node:test';
import { getMetricsResponse } from '../lib/http-metrics.ts';

test('metrics are hidden without configuration and reject non-Bearer credentials without exposing samples', async (t) => {
  const previous = process.env.METRICS_TOKEN;
  t.after(() => { if (previous === undefined) delete process.env.METRICS_TOKEN; else process.env.METRICS_TOKEN = previous; });
  for (const token of [undefined, '', '   ']) {
    if (token === undefined) delete process.env.METRICS_TOKEN; else process.env.METRICS_TOKEN = token;
    const response = await getMetricsResponse(new Request('http://localhost/api/metrics'));
    assert.equal(response.status, 404);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(await response.text(), 'Not found');
  }
  process.env.METRICS_TOKEN = 'synthetic-metrics-token';
  for (const authorization of ['', 'Bearer wrong', 'Basic synthetic-metrics-token']) {
    const response = await getMetricsResponse(new Request('http://localhost/api/metrics?token=synthetic-metrics-token', { headers: { Authorization: authorization } }));
    assert.equal(response.status, 401);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('www-authenticate'), 'Bearer');
    assert.equal(await response.text(), 'Unauthorized');
  }
});
