import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { DetectResult, DetectSignal, ProviderAdapter, UsageResult } from '@gary-ai-platform-monitor/core';
import { fetchGeminiUsage, hasGeminiCreds } from './usage.js';
import { fetchVertexUsage, findGcloud, getVertexProject } from './vertex.js';

const HOME = os.homedir();

export const geminiAdapter: ProviderAdapter = {
  meta: {
    id: 'gemini',
    displayName: 'Gemini',
    status: {
      pageUrl: 'https://status.cloud.google.com',
      strategy: 'custom',
    },
    capabilities: {
      percentWindows: true,
      costOnly: false,
      multiWindow: true,
    },
  },
  async detect(): Promise<DetectResult> {
    const signals: DetectSignal[] = [];
    const oauth = path.join(HOME, '.gemini', 'oauth_creds.json');
    if (fs.existsSync(oauth)) {
      signals.push({ kind: 'cli_credentials', detail: oauth });
    }
    const settings = path.join(HOME, '.gemini', 'settings.json');
    if (fs.existsSync(settings)) {
      signals.push({ kind: 'local_app_config', detail: settings });
    }
    const vertex = getVertexProject() !== null && findGcloud() !== null;
    if (vertex) {
      signals.push({ kind: 'local_app_config', detail: 'config.json gemini.vertexProject + gcloud' });
    }
    return {
      found: signals.length > 0,
      signals,
      confidence: hasGeminiCreds() || vertex ? 'high' : signals.length ? 'medium' : 'low',
    };
  },
  async fetchUsage(): Promise<UsageResult> {
    // Gemini CLI personal login has a quota %; without it, a configured Vertex AI project is pay-as-you-go.
    const project = hasGeminiCreds() ? null : getVertexProject();
    return project ? fetchVertexUsage(project) : fetchGeminiUsage();
  },
};

export { fetchGeminiUsage, mapQuotaBuckets } from './usage.js';
export { buildPriceTable, estimateCost, fetchVertexUsage, priceFor } from './vertex.js';
export default geminiAdapter;
