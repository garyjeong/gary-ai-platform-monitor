import * as fs from 'node:fs';
import * as path from 'node:path';
import { listAdapters } from './registry.js';
import type { DetectResult, ProviderAdapter } from './types.js';

export interface DiscoveryEntry {
  adapter: ProviderAdapter;
  detect: DetectResult;
}

/**
 * Run local detect() for every registered adapter.
 * Does not call fetchUsage or health.
 */
export async function scanProviders(
  adapters: ProviderAdapter[] = listAdapters()
): Promise<DiscoveryEntry[]> {
  const results = await Promise.all(
    adapters.map(async (adapter) => {
      try {
        const detect = await adapter.detect();
        return { adapter, detect };
      } catch {
        return {
          adapter,
          detect: {
            found: false,
            signals: [],
            confidence: 'low' as const,
          },
        };
      }
    })
  );
  return results;
}

function isExecutable(p: string): boolean {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * Absolute path of a CLI: fixed candidates first, then PATH.
 * Apps launched from Finder do not inherit the Homebrew PATH, so callers list Homebrew paths.
 */
export function findExecutable(
  name: string,
  candidates: string[] = [],
  env: NodeJS.ProcessEnv = process.env
): string | null {
  for (const c of candidates) if (isExecutable(c)) return c;
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, name);
    if (isExecutable(p)) return p;
  }
  return null;
}
