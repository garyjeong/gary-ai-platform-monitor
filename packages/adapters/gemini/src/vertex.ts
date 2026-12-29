/**
 * Pay-as-you-go Gemini on Vertex AI (Workspace / GCP project). There is no quota %, so the
 * row shows an estimated cost: gcloud login → Cloud Monitoring token counts per model
 * × Cloud Billing Catalog list price.
 *
 * ponytail: estimate only — list prices (no discounts or credits), Global SKUs for every
 * location (regional is ~10% more), and each model's highest output price (image/video
 * output costs more than text). Switch to the BigQuery billing export if exact cost matters.
 */

import { execFile } from 'node:child_process';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import {
  fetchJson,
  findExecutable,
  loadConfig,
  scrubSecrets,
  type UsageResult,
  type UsageWindow,
} from '@gary-ai-platform-monitor/core';

const execFileAsync = promisify(execFile);

const GCLOUD_CANDIDATES = [
  '/opt/homebrew/bin/gcloud',
  '/usr/local/bin/gcloud',
  path.join(os.homedir(), 'google-cloud-sdk', 'bin', 'gcloud'),
];
const TOKEN_METRIC = 'aiplatform.googleapis.com/publisher/online_serving/token_count';
/** Cloud Billing Catalog service id of "Vertex AI". */
const CATALOG_URL = 'https://cloudbilling.googleapis.com/v1/services/C7E2-9256-1C43/skus';
const PRICE_TTL_MS = 24 * 60 * 60_000;
const TIMEOUT_MS = 15_000;
const LOGIN_HINT = '터미널에서 gcloud auth login';
/** Recheck interval while signed out: a login is picked up within a minute, not the default 30. */
export const GCLOUD_AUTH_RECHECK_MS = 60_000;

export interface Price {
  input: number;
  output: number;
}
export type PriceTable = Map<string, Price>;
export type TokenTotals = Map<string, { input: number; output: number }>;

interface Sku {
  description?: string;
  pricingInfo?: Array<{
    pricingExpression?: { tieredRates?: Array<{ unitPrice?: { units?: string; nanos?: number } }> };
  }>;
}

export function getVertexProject(): string | null {
  return loadConfig().gemini?.vertexProject ?? null;
}

export function findGcloud(): string | null {
  return findExecutable('gcloud', GCLOUD_CANDIDATES);
}

/** "Gemini 4 Neon Global Text Output - Online Predictions" → standard per-token list prices. */
const SKU_RE = /^(Gemini .+?) Global (Text|Image|Video|Audio) (Input|Output) - (?:Online )?Predictions$/;

export function buildPriceTable(skus: Sku[]): PriceTable {
  const table: PriceTable = new Map();
  for (const sku of skus) {
    const m = SKU_RE.exec(sku.description ?? '');
    const rates = sku.pricingInfo?.[0]?.pricingExpression?.tieredRates;
    const unit = rates?.[rates.length - 1]?.unitPrice;
    if (!m || !unit) continue;
    const price = Number(unit.units ?? 0) + (unit.nanos ?? 0) / 1e9;
    const key = m[1]!.toLowerCase().replace(/\s+/g, '-');
    const p = table.get(key) ?? { input: 0, output: 0 };
    if (m[3] === 'Output') p.output = Math.max(p.output, price);
    else if (m[2] === 'Text') p.input = price;
    table.set(key, p);
  }
  return table;
}

/** Longest SKU name the model id starts with: "gemini-omni-1.2-flash" → "gemini-omni-1.2". */
export function priceFor(table: PriceTable, modelId: string): Price | undefined {
  let best: string | undefined;
  for (const key of table.keys()) {
    if ((modelId === key || modelId.startsWith(`${key}-`)) && key.length > (best?.length ?? 0)) best = key;
  }
  return best === undefined ? undefined : table.get(best);
}

/** USD for the given token totals; models without a list price are returned, not guessed. */
export function estimateCost(totals: TokenTotals, prices: PriceTable): { usd: number; unpriced: string[] } {
  let usd = 0;
  const unpriced: string[] = [];
  for (const [model, t] of totals) {
    const p = priceFor(prices, model);
    if (!p) unpriced.push(model);
    else usd += t.input * p.input + t.output * p.output;
  }
  return { usd, unpriced };
}

let priceCache: { table: PriceTable; at: number } | null = null;

async function loadPrices(token: string, fetchImpl?: typeof fetch): Promise<PriceTable | string> {
  if (priceCache && Date.now() - priceCache.at < PRICE_TTL_MS) return priceCache.table;
  const skus: Sku[] = [];
  let pageToken = '';
  do {
    const q = new URLSearchParams({ pageSize: '5000', currencyCode: 'USD' });
    if (pageToken) q.set('pageToken', pageToken);
    const res = await fetchJson<{ skus?: Sku[]; nextPageToken?: string }>(`${CATALOG_URL}?${q}`, {
      headers: { Authorization: `Bearer ${token}` },
      timeoutMs: 30_000,
      fetchImpl,
    });
    // A stale table beats no estimate.
    if (!res.ok) return priceCache?.table ?? `단가 조회 실패: ${res.errorMessage}`;
    skus.push(...(res.data.skus ?? []));
    pageToken = res.data.nextPageToken ?? '';
  } while (pageToken);
  const table = buildPriceTable(skus);
  priceCache = { table, at: Date.now() };
  return table;
}

type Fail = Pick<UsageResult, 'status' | 'errorKind' | 'errorMessage' | 'retryAfterMs'>;

/**
 * gcloud exits 1 both when offline (right after boot or wake) and when signed out; only
 * the second needs a login. `killed` means our own timeout stopped it.
 */
export function gcloudFailure(err: unknown): Fail {
  const { stderr = '', killed = false } = err as { stderr?: string; killed?: boolean };
  if (killed || /HTTPS?ConnectionPool|TransportError|Connection aborted|timed out/i.test(stderr)) {
    return { status: 'error', errorKind: 'network', errorMessage: '네트워크에 연결되지 않아 gcloud 토큰을 갱신하지 못했습니다' };
  }
  return {
    status: 'auth_required',
    errorKind: 'auth',
    retryAfterMs: GCLOUD_AUTH_RECHECK_MS,
    errorMessage: `gcloud 로그인 토큰을 받지 못했습니다 — ${LOGIN_HINT}`,
  };
}

async function gcloudToken(): Promise<string | Fail> {
  const bin = findGcloud();
  if (!bin) return gcloudFailure({});
  try {
    const { stdout } = await execFileAsync(bin, ['auth', 'print-access-token'], {
      encoding: 'utf8',
      timeout: TIMEOUT_MS,
      // Finder-launched apps get a bare PATH; gcloud's launcher looks for python on it.
      env: { ...process.env, PATH: `${path.dirname(bin)}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin` },
    });
    return stdout.trim() || gcloudFailure({});
  } catch (err) {
    return gcloudFailure(err);
  }
}

async function tokenTotals(
  project: string,
  token: string,
  start: Date,
  end: Date,
  fetchImpl?: typeof fetch
): Promise<TokenTotals | Fail> {
  const seconds = Math.max(60, Math.ceil((end.getTime() - start.getTime()) / 1000));
  const q = new URLSearchParams({
    filter: `metric.type="${TOKEN_METRIC}"`,
    'interval.startTime': start.toISOString(),
    'interval.endTime': end.toISOString(),
    'aggregation.alignmentPeriod': `${seconds}s`,
    'aggregation.perSeriesAligner': 'ALIGN_SUM',
    'aggregation.crossSeriesReducer': 'REDUCE_SUM',
  });
  q.append('aggregation.groupByFields', 'resource.label.model_user_id');
  q.append('aggregation.groupByFields', 'metric.label.type');
  const res = await fetchJson<{
    timeSeries?: Array<{
      metric?: { labels?: Record<string, string> };
      resource?: { labels?: Record<string, string> };
      points?: Array<{ value?: { int64Value?: string } }>;
    }>;
  }>(`https://monitoring.googleapis.com/v3/projects/${encodeURIComponent(project)}/timeSeries?${q}`, {
    headers: { Authorization: `Bearer ${token}` },
    timeoutMs: TIMEOUT_MS,
    fetchImpl,
  });
  if (!res.ok) {
    return res.errorKind === 'auth'
      ? { status: 'auth_required', errorKind: 'auth', retryAfterMs: GCLOUD_AUTH_RECHECK_MS, errorMessage: `Vertex AI 사용 기록 권한 없음 (HTTP ${res.status ?? '?'}) — ${LOGIN_HINT}` }
      : {
          status: 'error',
          errorKind: res.errorKind,
          retryAfterMs: res.retryAfterMs,
          errorMessage: scrubSecrets(`Vertex AI 사용 기록: ${res.errorMessage}`),
        };
  }
  const totals: TokenTotals = new Map();
  for (const s of res.data.timeSeries ?? []) {
    const model = s.resource?.labels?.model_user_id ?? 'unknown';
    const kind = s.metric?.labels?.type === 'output' ? 'output' : 'input';
    const n = (s.points ?? []).reduce((a, p) => a + Number(p.value?.int64Value ?? 0), 0);
    const t = totals.get(model) ?? { input: 0, output: 0 };
    t[kind] += n;
    totals.set(model, t);
  }
  return totals;
}

function costWindow(id: string, label: string, usd: number): UsageWindow {
  return { id, usedPercent: null, usedAbsolute: usd, unit: 'usd', label, source: 'estimated' };
}

export async function fetchVertexUsage(project: string, fetchImpl?: typeof fetch): Promise<UsageResult> {
  const now = new Date();
  const base = { providerId: 'gemini', windows: [], updatedAt: now.getTime() };
  const token = await gcloudToken();
  if (typeof token !== 'string') return { ...base, ...token };
  const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
  const [prices, today, month] = await Promise.all([
    loadPrices(token, fetchImpl),
    tokenTotals(project, token, dayStart, now, fetchImpl),
    tokenTotals(project, token, monthStart, now, fetchImpl),
  ]);
  for (const r of [today, month]) if (!(r instanceof Map)) return { ...base, ...r };
  if (typeof prices === 'string') return { ...base, status: 'error', errorKind: 'unknown', errorMessage: scrubSecrets(prices) };
  const t = estimateCost(today as TokenTotals, prices);
  const m = estimateCost(month as TokenTotals, prices);
  return {
    ...base,
    status: 'ok',
    observedAt: now.getTime(),
    windows: [costWindow('today', '오늘', t.usd), costWindow('month', '이번 달', m.usd)],
    note: m.unpriced.length ? `단가 없는 모델 제외: ${m.unpriced.join(', ')}` : `${project} · 예상 비용`,
  };
}
