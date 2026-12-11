import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEFAULT_CONFIG } from './types.js';
import {
  getProviderPref,
  mergeConfig,
  normalizeProviderPref,
  setProviderMonitor,
} from './config.js';

describe('normalizeProviderPref', () => {
  it('fills missing fields and couples showHealth to monitor', () => {
    const on = normalizeProviderPref({ monitor: true });
    assert.equal(on.monitor, true);
    assert.equal(on.showHealth, true);
    assert.equal(on.userHidden, false);

    const off = normalizeProviderPref({ monitor: false, showHealth: true });
    assert.equal(off.monitor, false);
    assert.equal(off.showHealth, false); // forced by coupling
  });
});

describe('mergeConfig', () => {
  it('deep-merges partial provider prefs with health coupled', () => {
    const base = structuredClone(DEFAULT_CONFIG);
    base.providers.claude = {
      monitor: false,
      showHealth: false,
      userHidden: true,
    };
    const merged = mergeConfig(base, {
      providers: {
        claude: { monitor: true },
      },
    });
    assert.equal(merged.providers.claude?.monitor, true);
    assert.equal(merged.providers.claude?.showHealth, true);
    // Explicit monitor:true clears the stale userHidden flag.
    assert.equal(merged.providers.claude?.userHidden, false);
  });
});

describe('setProviderMonitor', () => {
  it('toggles monitor+health together and userHidden', () => {
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.providers.claude = {
      monitor: true,
      showHealth: true,
      userHidden: false,
    };
    const off = setProviderMonitor(cfg, 'claude', false);
    assert.equal(off.providers.claude?.monitor, false);
    assert.equal(off.providers.claude?.showHealth, false);
    assert.equal(off.providers.claude?.userHidden, true);

    const on = setProviderMonitor(off, 'claude', true);
    assert.equal(on.providers.claude?.monitor, true);
    assert.equal(on.providers.claude?.showHealth, true);
    assert.equal(on.providers.claude?.userHidden, false);
  });
});

describe('getProviderPref', () => {
  it('returns defaults for missing provider', () => {
    const p = getProviderPref(DEFAULT_CONFIG, 'missing');
    assert.equal(p.monitor, false);
    assert.equal(p.showHealth, false);
  });
});

describe('mergeConfig health/scan clamps', () => {
  it('clamps interval and preserves nested scan fields', () => {
    const merged = mergeConfig(DEFAULT_CONFIG, {
      health: { enabled: true, intervalSeconds: 999, showInMenuBar: false },
      scan: { intervalMinutes: 5, includeBrowserCookies: true },
    });
    assert.equal(merged.health.intervalSeconds, 300);
    assert.equal(merged.health.showInMenuBar, false);
    assert.equal(merged.scan.includeBrowserCookies, true);
    assert.equal(merged.scan.intervalMinutes, 5);
  });

  it('defaults interval when invalid', () => {
    const merged = mergeConfig(DEFAULT_CONFIG, {
      health: { enabled: true, intervalSeconds: Number.NaN, showInMenuBar: true },
    });
    assert.equal(merged.health.intervalSeconds, 60);
  });
});

describe('setProviderMonitor batch semantics', () => {
  it('applies multiple toggles with consistent userHidden + health', () => {
    let cfg = structuredClone(DEFAULT_CONFIG);
    cfg = setProviderMonitor(cfg, 'claude', true);
    cfg = setProviderMonitor(cfg, 'grok', true);
    cfg = setProviderMonitor(cfg, 'cursor', false);
    assert.equal(cfg.providers.claude?.monitor, true);
    assert.equal(cfg.providers.claude?.showHealth, true);
    assert.equal(cfg.providers.claude?.userHidden, false);
    assert.equal(cfg.providers.grok?.monitor, true);
    assert.equal(cfg.providers.cursor?.monitor, false);
    assert.equal(cfg.providers.cursor?.showHealth, false);
    assert.equal(cfg.providers.cursor?.userHidden, true);
  });
});

describe('widget + resources config', () => {
  it('drops removed widget options and keeps valid ones', () => {
    const merged = mergeConfig(DEFAULT_CONFIG, {
      widget: {
        visible: true, pinned: ['a', 'b', 'c', 'd'], opacity: 10, size: 'medium', clickThrough: true, overFullScreen: true,
      } as never,
    });
    assert.equal(merged.widget.visible, true);
    assert.deepEqual(merged.widget.pinned, ['a', 'b', 'c']);
    assert.equal(merged.widget.opacity, 40);
    assert.equal('size' in merged.widget, false);
    assert.equal('clickThrough' in merged.widget, false);
    assert.equal('overFullScreen' in merged.widget, false);
  });

  it('resources default to shown', () => {
    const merged = mergeConfig(DEFAULT_CONFIG, {});
    assert.deepEqual(merged.resources, { showInPopover: true, showInWidget: true });
    assert.equal(mergeConfig(DEFAULT_CONFIG, { resources: { showInPopover: false, showInWidget: true } }).resources.showInPopover, false);
  });
});

describe('mergeConfig gemini', () => {
  it('keeps a hand-written Vertex project and drops a blank one', () => {
    assert.deepEqual(mergeConfig(DEFAULT_CONFIG, { gemini: { vertexProject: ' my-proj ' } }).gemini, { vertexProject: 'my-proj' });
    assert.equal(mergeConfig(DEFAULT_CONFIG, { gemini: { vertexProject: '' } }).gemini, undefined);
  });
});
