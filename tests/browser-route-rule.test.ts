import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { test } from 'node:test';
import type { BrowserContext, Page, Route } from 'playwright-core';
import type { AppConfig } from '../src/config/schema.ts';
import { languageOf } from '../src/shared/language.ts';
import { toolText } from '../src/shared/messages/tools.ts';
import { BrowserFailure, PlaywrightBrowser, type WorkContextOptions } from '../src/tools/browser/driver.ts';
import { startEgressProxy, type EgressProxyOptions } from '../src/tools/browser/egress-proxy.ts';
import { webRuleVerdict, type WebRules } from '../src/tools/browser/route.ts';
import { BrowserSession } from '../src/tools/browser/session.ts';
import { browserOpen, browserRead } from '../src/tools/builtin/browser.ts';
import type { ToolContext } from '../src/tools/types.ts';
import { FakeBrowserDriver } from './helpers/fake-browser.ts';
import { testConfig } from './helpers.ts';

// 束 A の審査: web_fetch（WebFetch）の deny・ask の決まりは browser_open の入口の URL でしか見ていなかった。
// タブの中の遷移（リダイレクト・リンク・location 代入）にも web_fetch と同じ決まりを当てる。本物のブラウザは起動しない

const RULES: WebRules = {
  denied: host => host === 'denied.example.com' || host.endsWith('.denied.example.com'),
  asked: host => host === 'asked.example.net',
};
const verdict = (url: string, over: { mainFrame?: boolean; entryUrl?: string; rules?: WebRules } = {}) =>
  webRuleVerdict({ url, mainFrame: over.mainFrame ?? true, entryUrl: over.entryUrl, rules: over.rules ?? RULES });
const refused = (url: string, over: Parameters<typeof verdict>[1] = {}): boolean => { const v = verdict(url, over); return !v.allow && v.reason === 'rule'; };

test('純関数: deny のホスト（サブドメインも）への遷移は、入口でも枠でも断る', () => {
  assert.equal(refused('https://denied.example.com/a'), true);
  assert.equal(refused('https://www.denied.example.com/a?x=1'), true);
  assert.equal(refused('http://denied.example.com/', { entryUrl: 'http://denied.example.com/' }), true);
  assert.equal(refused('https://denied.example.com/frame', { mainFrame: false }), true);
});

test('純関数: ask のホストへは、goto の最中の main frame で入口と同じホストの中だけ通す（web_fetch の転送と同じ）', () => {
  assert.equal(verdict('https://asked.example.net/a', { entryUrl: 'https://asked.example.net/a' }).allow, true);
  assert.equal(verdict('https://asked.example.net/login?next=a', { entryUrl: 'https://asked.example.net/a' }).allow, true);
  // goto のあとの移動（入口なし）・別のホストの入口からのリダイレクト・枠は断る
  assert.equal(refused('https://asked.example.net/b'), true);
  assert.equal(refused('https://asked.example.net/b', { entryUrl: 'https://public.example.org/' }), true);
  assert.equal(refused('https://asked.example.net/b', { mainFrame: false, entryUrl: 'https://asked.example.net/a' }), true);
});

test('純関数: 決まりに当たらないホスト・ループバック・http(s) 以外は見ない', () => {
  assert.equal(verdict('https://public.example.org/a').allow, true);
  const all: WebRules = { denied: () => true, asked: () => true };
  assert.equal(verdict('http://localhost:5173/', { rules: all }).allow, true);
  assert.equal(verdict('http://127.0.0.1:5173/a', { rules: all }).allow, true);
  assert.equal(verdict('http://[::1]:5173/a', { rules: all }).allow, true);
  assert.equal(verdict('data:text/html,x', { rules: all }).allow, true);
  // 場所の指定なしの決まり（WebFetch だけ）は、公開のホスト全部に当たる
  assert.equal(refused('https://public.example.org/a', { rules: all }), true);
});

// ---- driver の #intercept（偽の Route / Request / Frame / Page） ----

interface FakePage { on: () => void; url: () => string; opener: () => Promise<FakePage | null>; goto?: (url: string) => Promise<null> }
type Handler = (route: Route) => Promise<void>;

function rig(rules: (() => WebRules) | undefined, loopback?: (url: string) => boolean) {
  let handler: Handler | undefined;
  const context = { on: () => {}, route: async (_pattern: string, fn: Handler) => { handler = fn; }, pages: () => [] as Page[] } as unknown as BrowserContext;
  const browser = new PlaywrightBrowser(context, () => [], loopback, undefined, rules);
  const log: string[] = [];
  const page = (url: string): FakePage => ({ on: () => {}, url: () => url, opener: async () => null });
  const route = (target: FakePage, url: string, over: { redirectedFrom?: string; navigation?: boolean; main?: boolean } = {}): Route => {
    const frame = { parentFrame: () => (over.main === false ? {} : null), page: () => target, url: () => target.url() };
    const request = {
      url: () => url, method: () => 'GET', isNavigationRequest: () => over.navigation !== false, frame: () => frame,
      redirectedFrom: () => (over.redirectedFrom === undefined ? null : { url: () => over.redirectedFrom }),
    };
    return { request: () => request, continue: async () => { log.push('continue'); }, abort: async (code?: string) => { log.push(`abort:${code}`); } } as unknown as Route;
  };
  const fire = async (target: FakePage, url: string, over: Parameters<typeof route>[2] = {}) => { await handler!(route(target, url, over)); const last = log.at(-1); log.length = 0; return last; };
  return { browser, page, fire, install: () => browser.install() };
}

test('driver: ページからの移動・リダイレクトで deny のホストへ行くと abort し、refusal に rule が入る。枠の遷移も断る', async () => {
  const r = rig(() => RULES);
  await r.install();
  const tab = r.page('https://public.example.org/page');
  const wrapper = r.browser.wrap(tab as unknown as Page);
  assert.equal(await r.fire(tab, 'https://denied.example.com/a'), 'abort:blockedbyclient');
  assert.equal(wrapper.lastRefusal(), 'rule');
  wrapper.refusal = undefined;
  assert.equal(await r.fire(tab, 'https://denied.example.com/a', { redirectedFrom: 'https://public.example.org/go' }), 'abort:blockedbyclient');
  assert.equal(wrapper.lastRefusal(), 'rule');
  assert.equal(await r.fire(tab, 'https://denied.example.com/frame', { main: false }), 'abort:blockedbyclient');
  // 部品の読み込みは遷移ではないので見ない
  assert.equal(await r.fire(tab, 'https://denied.example.com/img.png', { navigation: false }), 'continue');
  assert.equal(await r.fire(tab, 'https://public.example.org/b'), 'continue');
});

test('driver: 開発サーバー（ループバック）のページからのリンク・リダイレクトでも、deny・ask のホストへは出られない', async () => {
  const r = rig(() => RULES, url => url.startsWith('http://localhost:5173/'));
  await r.install();
  const tab = r.page('http://localhost:5173/');
  const wrapper = r.browser.wrap(tab as unknown as Page);
  assert.equal(await r.fire(tab, 'https://denied.example.com/a'), 'abort:blockedbyclient');
  assert.equal(wrapper.lastRefusal(), 'rule');
  assert.equal(await r.fire(tab, 'https://asked.example.net/a'), 'abort:blockedbyclient');
  assert.equal(await r.fire(tab, 'https://asked.example.net/a', { redirectedFrom: 'http://localhost:5173/out' }), 'abort:blockedbyclient');
  assert.equal(await r.fire(tab, 'http://localhost:5173/next'), 'continue');
});

test('driver: ask のホストは goto の入口と同じホストの中だけ通し、goto が終わったあとの移動は断る（blocked_rule の失敗になる）', async () => {
  const r = rig(() => RULES);
  await r.install();
  const tab = r.page('about:blank');
  const wrapper = r.browser.wrap(tab as unknown as Page);
  const results: string[] = [];
  tab.goto = async url => {
    results.push((await r.fire(tab, url)) ?? '');
    results.push((await r.fire(tab, 'https://asked.example.net/login', { redirectedFrom: url })) ?? '');
    return null;
  };
  await wrapper.goto('https://asked.example.net/a', 1000);
  assert.deepEqual(results, ['continue', 'continue']);
  // 公開のページの入口から ask のホストへリダイレクト → goto の失敗として blocked_rule
  tab.goto = async url => {
    assert.equal(await r.fire(tab, url), 'continue');
    assert.equal(await r.fire(tab, 'https://asked.example.net/a', { redirectedFrom: url }), 'abort:blockedbyclient');
    throw new Error('net::ERR_BLOCKED_BY_CLIENT');
  };
  await assert.rejects(wrapper.goto('https://public.example.org/go', 1000), (e: unknown) => e instanceof BrowserFailure && e.code === 'blocked' && e.key === 'browser.blocked_rule');
  // goto のあとは入口が残らない: 同じ ask のホストの中の移動（クリックなど）も断る
  tab.url = () => 'https://asked.example.net/a';
  assert.equal(await r.fire(tab, 'https://asked.example.net/b'), 'abort:blockedbyclient');
});

test('driver: 決まりは遷移のたびに読む。読めずに例外なら断る。決まりの関数が無い（ログイン用の窓）なら働かない', async () => {
  let rules: WebRules = { denied: () => false, asked: () => false };
  const r = rig(() => rules);
  await r.install();
  const tab = r.page('https://public.example.org/');
  r.browser.wrap(tab as unknown as Page);
  assert.equal(await r.fire(tab, 'https://denied.example.com/a'), 'continue');
  rules = RULES;
  assert.equal(await r.fire(tab, 'https://denied.example.com/a'), 'abort:blockedbyclient');
  const broken = rig(() => { throw new Error('config'); });
  await broken.install();
  const tab2 = broken.page('https://public.example.org/');
  broken.browser.wrap(tab2 as unknown as Page);
  assert.equal(await broken.fire(tab2, 'https://public.example.org/b'), 'abort:blockedbyclient');
  const off = rig(undefined);
  await off.install();
  const tab3 = off.page('https://public.example.org/');
  off.browser.wrap(tab3 as unknown as Page);
  assert.equal(await off.fire(tab3, 'https://denied.example.com/a'), 'continue');
});

// ---- BrowserSession の配線（偽のブラウザ） ----

function sessionRig(t: { after: (fn: () => void | Promise<void>) => void }) {
  const config: AppConfig = testConfig();
  config.tools.browser.enabled = true;
  const p = config.tools.permissions;
  config.tools.permissions = { ...p, deny: [...p.deny, 'WebFetch(domain:denied.example.com)'], ask: [...p.ask, 'web_fetch(domain:=asked.example.net)'] };
  const driver = new FakeBrowserDriver();
  const session = new BrowserSession({ driver, config: () => config, paths: { browserProfile: 'C:\\data\\browser-profile' }, notify: () => undefined });
  t.after(() => session.close());
  return { config, driver, session };
}

const call = (attended: boolean, loopback: boolean) => ({ grant: { conversationId: 'c1', runId: 'r1', attended, loopback }, signal: new AbortController().signal });

test('session: 持ち主のブラウザ・作業用の文脈の両方に、web_fetch の deny・ask を毎回読む決まりが渡る。ログイン用の窓には渡らない', async t => {
  const r = sessionRig(t);
  await r.session.run(call(true, false), async api => { await api.openTab('owner'); });
  const owner = r.driver.current!.options.webRules;
  assert.ok(owner, '持ち主のブラウザに渡る');
  assert.equal(owner().denied('www.denied.example.com'), true);
  assert.equal(owner().asked('asked.example.net'), true);
  assert.equal(owner().asked('www.asked.example.net'), false, 'domain:= はそのホストだけ');
  assert.equal(owner().denied('public.example.org'), false);
  r.config.tools.permissions = { ...r.config.tools.permissions, deny: [...r.config.tools.permissions.deny, 'WebFetch(domain:later.example.com)'] };
  assert.equal(owner().denied('later.example.com'), true, '設定を変えると、起動し直さずに効く');

  await r.session.run(call(false, true), async api => { await api.openTab('work'); });
  const work = (r.driver.context!.contextOptions as WorkContextOptions).webRules;
  assert.ok(work, '作業用の文脈に渡る');
  assert.equal(work().denied('denied.example.com'), true);
  assert.equal(work().asked('asked.example.net'), true);

  const login = sessionRig(t);
  await login.session.openLogin();
  assert.equal(login.driver.current!.options.webRules, undefined, 'ログイン窓は持ち主が自分で操作するので付けない');
});

// ---- 中継（context.route はリダイレクトの 1 歩を見ないので、deny は中継でも断る） ----

const proxyAuth = `Proxy-Authorization: Basic ${Buffer.from('beat:pw').toString('base64')}\r\n`;
const proxyStatus = (port: number, text: string): Promise<number> => new Promise(done => {
  const socket = connect(port, '127.0.0.1');
  let out = '';
  socket.on('data', chunk => { out += chunk.toString('latin1'); if (out.includes('\r\n\r\n')) { socket.destroy(); done(Number(/^HTTP\/1\.\d (\d{3})/u.exec(out)?.[1] ?? 0)); } });
  socket.on('error', () => done(0));
  socket.on('connect', () => socket.write(text));
});
const connectTo = (target: string): string => `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${proxyAuth}\r\n`;
const plainGet = (host: string): string => `GET http://${host}/ HTTP/1.1\r\nHost: ${host}\r\n${proxyAuth}\r\n`;

async function proxyRig(t: { after: (fn: () => void | Promise<void>) => void }, denyRule: EgressProxyOptions['denyRule']) {
  const sinkServer = createServer((_req, res) => { res.end('sink'); });
  await new Promise<void>(done => sinkServer.listen(0, '127.0.0.1', done));
  const sinkPort = (sinkServer.address() as AddressInfo).port;
  const resolved: string[] = [];
  const proxy = await startEgressProxy({
    username: 'beat', password: 'pw', denyRule,
    resolve: async host => { resolved.push(host); return ['93.184.216.34']; },
    connect: () => connect(sinkPort, '127.0.0.1'),
  });
  t.after(async () => { await proxy.close(); sinkServer.close(); sinkServer.closeAllConnections(); });
  return { proxy, resolved };
}

test('中継: deny のホスト（サブドメイン・大文字・末尾のドットも）への CONNECT と平の http は、名前を引く前に 403。ほかのホストは通る', async t => {
  const r = await proxyRig(t, host => RULES.denied(host));
  for (const target of ['denied.example.com:443', 'WWW.Denied.Example.Com.:443']) assert.equal(await proxyStatus(r.proxy.port, connectTo(target)), 403, target);
  assert.equal(await proxyStatus(r.proxy.port, plainGet('denied.example.com')), 403);
  assert.deepEqual(r.resolved, []);
  assert.equal(await proxyStatus(r.proxy.port, connectTo('public.example.org:443')), 200);
  assert.equal(await proxyStatus(r.proxy.port, plainGet('public.example.org')), 200);
  assert.equal(r.proxy.stats().blocked, 3);
});

test('中継: 決まりが読めずに例外なら断る。denyRule が無ければ今までどおり通る', async t => {
  const broken = await proxyRig(t, () => { throw new Error('config'); });
  assert.equal(await proxyStatus(broken.proxy.port, connectTo('public.example.org:443')), 403);
  const open = await proxyRig(t, undefined);
  assert.equal(await proxyStatus(open.proxy.port, connectTo('denied.example.com:443')), 200);
});

test('session: 持ち主のブラウザ・作業用の土台・会話の文脈の中継に deny の決まりが付く（毎回読む）。ログイン用の窓の中継には付けない', async t => {
  const config: AppConfig = testConfig();
  config.tools.browser.enabled = true;
  config.tools.permissions = { ...config.tools.permissions, deny: [...config.tools.permissions.deny, 'WebFetch(domain:denied.example.com)'] };
  const made: EgressProxyOptions[] = [];
  const session = new BrowserSession({ driver: new FakeBrowserDriver(), config: () => config, paths: { browserProfile: 'C:\\data\\browser-profile' }, notify: () => undefined, startProxy: options => { made.push(options); return startEgressProxy(options); } });
  t.after(() => session.close());
  await session.run(call(true, false), async api => { await api.openTab('owner'); });
  await session.run(call(false, true), async api => { await api.openTab('work'); });
  assert.equal(made.length, 3, '持ち主・作業用の土台・会話の文脈');
  for (const options of made) {
    assert.equal(options.denyRule?.('www.denied.example.com'), true);
    assert.equal(options.denyRule?.('public.example.org'), false);
  }
  config.tools.permissions = { ...config.tools.permissions, deny: [...config.tools.permissions.deny, 'WebFetch(domain:later.example.com)'] };
  assert.equal(made[0]!.denyRule?.('later.example.com'), true, '設定を変えると、起動し直さずに効く');
  await session.close();
  made.length = 0;
  await session.openLogin();
  assert.equal(made.length, 1);
  assert.equal(made[0]!.denyRule, undefined);
});

// ---- 道具（偽のブラウザ）: リダイレクトで着いたページも、決まりに当たれば中身を返さない ----

function toolRig(t: { after: (fn: () => void | Promise<void>) => void }) {
  const config: AppConfig = testConfig();
  config.tools.browser.enabled = true;
  const p = config.tools.permissions;
  config.tools.permissions = { ...p, deny: [...p.deny, 'WebFetch(domain:denied.example.com)'], ask: [...p.ask, 'WebFetch(domain:=asked.example.net)'] };
  const driver = new FakeBrowserDriver();
  const session = new BrowserSession({ driver, config: () => config, paths: { browserProfile: 'C:\\data\\browser-profile' }, notify: () => undefined });
  t.after(() => session.close());
  const ctx = (): ToolContext => ({
    runId: 'r1', conversationId: 'c1', kind: 'chat', signal: new AbortController().signal, config, workspace: 'C:\\work',
    taint: { tainted: false, sources: [] }, log: () => undefined, services: { browser: session }, model: { id: 'm', vision: true },
  } as unknown as ToolContext);
  return { config, driver, session, ctx };
}

test('browser_open: 入口のリダイレクトで deny・ask のホストに着いたら、中身を返さずタブも閉じる（blocked_rule）', async t => {
  const r = toolRig(t);
  const blockedRule = toolText(languageOf(r.config), 'browser.blocked_rule');
  r.driver.site('https://public.example.org/to-denied', { title: 'T', text: 'DENIED-BODY', finalUrl: 'https://denied.example.com/x' });
  r.driver.site('https://public.example.org/to-asked', { title: 'T', text: 'ASKED-BODY', finalUrl: 'https://asked.example.net/x' });
  for (const [url, body] of [['https://public.example.org/to-denied', 'DENIED-BODY'], ['https://public.example.org/to-asked', 'ASKED-BODY']] as const) {
    const out = await browserOpen.execute({ url }, r.ctx());
    assert.equal(out.isError, true, url);
    assert.ok(!out.content.includes(body), url);
    assert.ok(out.content.includes(blockedRule), url);
    assert.equal(r.session.tabCount('c1'), 0, url);
  }
});

test('browser_open: 持ち主が確かめた ask のホストの入口（同じホストの中のリダイレクトも）は読める。そのタブがあとで deny・別の ask のホストに移ったら読まない', async t => {
  const r = toolRig(t);
  r.driver.site('https://asked.example.net/a', { title: 'A', text: 'ASKED-OK', finalUrl: 'https://asked.example.net/login' });
  const opened = await browserOpen.execute({ url: 'https://asked.example.net/a' }, r.ctx());
  assert.notEqual(opened.isError, true);
  assert.ok(opened.content.includes('ASKED-OK'));
  const again = await browserRead.execute({}, r.ctx());
  assert.ok(again.content.includes('ASKED-OK'), '同じホストにいるあいだは読み直せる');
  // 本物では route が見ないリダイレクトで着いた形（偽のブラウザは URL だけ移す）
  const page = r.driver.current!.pageList[0]!;
  page.navigateTo('https://denied.example.com/');
  assert.equal((await browserRead.execute({}, r.ctx())).isError, true);
  r.config.tools.permissions = { ...r.config.tools.permissions, ask: [...r.config.tools.permissions.ask, 'WebFetch(domain:other-asked.example.net)'] };
  page.navigateTo('https://other-asked.example.net/');
  assert.equal((await browserRead.execute({}, r.ctx())).isError, true, '確かめたのは asked.example.net だけ');
  page.navigateTo('https://public.example.org/');
  const publicRead = await browserRead.execute({}, r.ctx());
  assert.notEqual(publicRead.isError, true, '決まりに当たらない公開のページは今までどおり');
  assert.ok(publicRead.content.includes('https://public.example.org/'));
});

test('browser_open: 入口が ask に当たらずに開いたタブは、あとでそのホストが ask になったら読まない（確かめていないので）', async t => {
  const r = toolRig(t);
  r.driver.site('https://public.example.org/', { title: 'P', text: 'PUBLIC-BODY' });
  assert.notEqual((await browserOpen.execute({ url: 'https://public.example.org/' }, r.ctx())).isError, true);
  r.config.tools.permissions = { ...r.config.tools.permissions, ask: [...r.config.tools.permissions.ask, 'WebFetch(domain:public.example.org)'] };
  const read = await browserRead.execute({}, r.ctx());
  assert.equal(read.isError, true);
  assert.ok(!read.content.includes('PUBLIC-BODY'));
});
