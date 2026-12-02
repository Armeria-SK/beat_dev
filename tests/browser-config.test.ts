import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConfigError, defaultConfig, parseConfig } from '../src/config/store.ts';
import { browserSitesOf } from '../src/config/permissions.ts';
import { BROWSER_SITE_PATTERN } from '../src/config/schema.ts';
import { testConfig } from './helpers.ts';

const withBrowser = (browser: unknown) => ({ ...JSON.parse(JSON.stringify(testConfig())), tools: { browser } });

test('tools.browser: 既定は無効・auto・headless・空の一覧・limits の既定（T-01）', () => {
  const b = defaultConfig().tools.browser;
  assert.equal(b.enabled, false);
  assert.equal(b.channel, 'auto');
  assert.equal(b.executablePath, '');
  assert.equal(b.headless, true);
  assert.equal('sites' in b, false, '操作を許すサイトは tools.permissions.allow へ移った');
  assert.deepEqual(browserSitesOf(defaultConfig()), []);
  assert.deepEqual(b.limits, { maxTabs: 3, navigationTimeoutSec: 30, actionTimeoutSec: 10, idleCloseMinutes: 10, pageChars: 20000, maxMbPerMinute: 50 });
  assert.equal('localOk' in b, false, 'localOk は作らない');
  assert.deepEqual(parseConfig({ version: 1, server: {}, routing: {} }).tools.browser, b, '書かない設定でも既定が入る');
  assert.deepEqual(parseConfig(withBrowser({ enabled: true })).tools.browser, { ...b, enabled: true });
});

test('tools.browser.limits: 範囲の端は通り、越えたら ConfigError（丸めない）', () => {
  const edges: Array<[string, number, number]> = [
    ['maxTabs', 1, 8], ['navigationTimeoutSec', 5, 120], ['actionTimeoutSec', 1, 60],
    ['idleCloseMinutes', 1, 120], ['pageChars', 2000, 100000], ['maxMbPerMinute', 1, 500],
  ];
  for (const [key, min, max] of edges) {
    for (const ok of [min, max]) {
      const config = parseConfig(withBrowser({ limits: { [key]: ok } }));
      assert.equal((config.tools.browser.limits as Record<string, number>)[key], ok, `${key}=${ok}`);
    }
    for (const bad of [min - 1, max + 1]) {
      assert.throws(() => parseConfig(withBrowser({ limits: { [key]: bad } })), (e: unknown) => e instanceof ConfigError && e.issues.some(i => i.path.startsWith(`tools.browser.limits.${key}`)), `${key}=${bad}`);
    }
  }
  assert.throws(() => parseConfig(withBrowser({ limits: { maxTabs: 1.5 } })), ConfigError);
  assert.throws(() => parseConfig(withBrowser({ limits: { unknown: 1 } })), ConfigError);
  assert.throws(() => parseConfig(withBrowser({ localOk: true })), ConfigError, '未知のキー（localOk）は断る');
  assert.throws(() => parseConfig(withBrowser({ channel: 'firefox' })), ConfigError);
});

const withAllow = (...allow: string[]) => ({ ...JSON.parse(JSON.stringify(testConfig())), tools: { permissions: { allow, ask: [], deny: [] } } });

// 許可の刷新 第 1 弾: 操作を許すサイトは tools.permissions.allow の browser_act(domain:…)（古い tools.browser.sites は読むときにここへ移す）
test('tools.permissions.allow の browser_act(domain:…): 書き方の検査（example.com と =example.com は通り、browserSitesOf が今までの sites と同じ形で返す）', () => {
  for (const ok of ['example.com', '=example.com', 'a.b.example.co.jp', 'xn--n8jok5ay5dzabd5bym9f0cm5685rrjetr6pdxa.jp', '=www.example.com']) {
    assert.deepEqual(browserSitesOf(parseConfig(withAllow(`browser_act(domain:${ok})`))), [ok], ok);
    assert.match(ok, new RegExp(BROWSER_SITE_PATTERN, 'u'));
  }
  for (const bad of ['*.example.com', 'example.com/path', 'localhost', '1.2.3.4', 'example.com:8080', 'http://example.com', '', '==example.com', '-a.example.com', 'example..com', 'example.com.']) {
    assert.throws(() => parseConfig(withAllow(`browser_act(domain:${bad})`)), (e: unknown) => e instanceof ConfigError && e.issues.some(i => i.path.startsWith('tools.permissions')), JSON.stringify(bad));
  }
  assert.throws(() => parseConfig(withAllow(`browser_act(domain:${'a'.repeat(250)}.com)`)), ConfigError, '254 文字まで（ホスト名の長さ）');
  assert.throws(() => parseConfig(withAllow(...Array.from({ length: 501 }, (_, i) => `browser_act(domain:s${i}.example.com)`))), ConfigError, '一覧は 500 件まで');
  assert.equal(parseConfig(withAllow(...Array.from({ length: 100 }, (_, i) => `browser_act(domain:s${i}.example.com)`))).tools.permissions.allow.length, 100);
});

test('古い tools.browser.sites: 読むとき browser_act(domain:…) の allow へ移る。同じものの重なりは 1 つになり、書けない行は移さず読み込みは止まらない', () => {
  const moved = parseConfig(withBrowser({ sites: ['example.com', 'example.com', '=example.com', 'a.test.com'] }));
  assert.deepEqual(browserSitesOf(moved), ['example.com', '=example.com', 'a.test.com']);
  assert.equal('sites' in moved.tools.browser, false);
  const skipped = parseConfig(withBrowser({ sites: ['*.example.com', 'ok.example.com'] }));
  assert.deepEqual(browserSitesOf(skipped), ['ok.example.com']);
});

test('tools.browser: channel が path なのに executablePath が空なら誤り。executablePath は絶対パス', () => {
  assert.throws(() => parseConfig(withBrowser({ channel: 'path' })), (e: unknown) => e instanceof ConfigError && e.issues.some(i => i.path.startsWith('tools.browser.executablePath')));
  assert.throws(() => parseConfig(withBrowser({ channel: 'path', executablePath: '' })), ConfigError);
  assert.throws(() => parseConfig(withBrowser({ channel: 'path', executablePath: 'chrome.exe' })), ConfigError);
  assert.throws(() => parseConfig(withBrowser({ executablePath: 'relative/chrome' })), ConfigError, 'path でなくても相対は誤り');
  const abs = process.platform === 'win32' ? 'C:\\Program Files\\Browser\\browser.exe' : '/usr/bin/browser';
  assert.equal(parseConfig(withBrowser({ channel: 'path', executablePath: abs })).tools.browser.executablePath, abs, 'ファイルが無くても保存は通る');
  assert.equal(parseConfig(withBrowser({ channel: 'chrome' })).tools.browser.channel, 'chrome');
});
