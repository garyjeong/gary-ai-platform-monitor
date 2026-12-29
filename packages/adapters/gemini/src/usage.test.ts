import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { mapQuotaBuckets, pickPrimaryWindows } from './usage.js';
import { GCLOUD_AUTH_RECHECK_MS, buildPriceTable, estimateCost, gcloudFailure, priceFor } from './vertex.js';

describe('mapQuotaBuckets', () => {
  it('converts remainingFraction to used percent', () => {
    const windows = mapQuotaBuckets([
      { modelId: 'gemini-2.5-pro', remainingFraction: 0.25, resetTime: '2026-08-04T00:00:00Z' },
      { modelId: 'gemini-2.5-flash', remainingFraction: 1 },
    ]);
    assert.equal(windows.length, 2);
    assert.equal(windows[0]?.usedPercent, 75);
    assert.equal(windows[1]?.usedPercent, 0);
  });
});

describe('pickPrimaryWindows', () => {
  it('sorts highest used first', () => {
    const w = pickPrimaryWindows(mapQuotaBuckets([
      { modelId: 'a', remainingFraction: 0.9 },
      { modelId: 'b', remainingFraction: 0.1 },
    ]));
    assert.equal(w[0]?.usedPercent, 90);
  });
});

describe('mapQuotaBuckets guards', () => {
  it('never emits NaN resetsAt; valid reset → fixed window', () => {
    const w = mapQuotaBuckets([
      { modelId: 'bad-reset', remainingFraction: 0.5, resetTime: 'not a date' },
      { modelId: 'good', remainingFraction: 0.5, resetTime: '2026-09-29T00:00:00Z' },
      { modelId: 'nan', remainingFraction: Number.NaN },
    ]);
    assert.equal(w.length, 2);
    assert.equal(w[0]?.resetsAt, undefined);
    assert.equal(w[0]?.windowKind, undefined);
    assert.equal(w[1]?.resetsAt, Date.parse('2026-09-29T00:00:00Z') / 1000);
    assert.equal(w[1]?.windowKind, 'fixed');
  });
});

describe('Vertex AI cost estimate', () => {
  const sku = (description: string, nanos: number) => ({
    description,
    pricingInfo: [{ pricingExpression: { tieredRates: [{ unitPrice: { units: '0', nanos } }] } }],
  });
  const prices = buildPriceTable([
    sku('Gemini 4 Neon Global Text Input - Online Predictions', 3000),
    sku('Gemini 4 Neon Global Text Output - Online Predictions', 15000),
    sku('Gemini 4 Neon Global Text Output - Deferred Predictions', 7500), // batch price ignored
    sku('Gemini Omni 1.2 Global Text Output - Online Predictions', 9000),
    sku('Gemini Omni 1.2 Global Video Output - Online Predictions', 12000), // highest output wins
    sku('Gemini 3.8 Flash Global Text Input - Predictions', 1500),
  ]);

  it('maps model ids to SKU names by longest prefix', () => {
    assert.deepEqual(priceFor(prices, 'gemini-4-neon'), { input: 3e-6, output: 1.5e-5 });
    assert.equal(priceFor(prices, 'gemini-omni-1.2-flash')?.output, 1.2e-5);
    assert.equal(priceFor(prices, 'gemini-3.8-flash')?.input, 1.5e-6);
    assert.equal(priceFor(prices, 'gemini-4-neonx'), undefined);
  });

  it('sums cost and reports unpriced models instead of guessing', () => {
    const { usd, unpriced } = estimateCost(
      new Map([
        ['gemini-4-neon', { input: 1_000_000, output: 100_000 }],
        ['mystery-model', { input: 5, output: 5 }],
      ]),
      prices
    );
    assert.ok(Math.abs(usd - 4.5) < 1e-9); // 1M × $3/M + 100K × $15/M
    assert.deepEqual(unpriced, ['mystery-model']);
  });
});

describe('gcloudFailure', () => {
  it('offline or timed out → network error, not a login request', () => {
    const stderr =
      "ERROR: (gcloud.auth.print-access-token) HTTPSConnectionPool(host='oauth2.googleapis.com', port=443): " +
      'Max retries exceeded with url: /token (Caused by NameResolutionError("Failed to resolve"))';
    for (const err of [{ stderr }, { killed: true }]) {
      const r = gcloudFailure(err);
      assert.equal(r.status, 'error');
      assert.equal(r.errorKind, 'network');
    }
  });

  it('expired login → auth_required, rechecked within a minute', () => {
    const r = gcloudFailure({
      stderr:
        'ERROR: (gcloud.auth.print-access-token) There was a problem refreshing your current auth tokens: ' +
        'Reauthentication failed. cannot prompt during non-interactive execution.',
    });
    assert.equal(r.status, 'auth_required');
    assert.equal(r.retryAfterMs, GCLOUD_AUTH_RECHECK_MS);
  });
});
