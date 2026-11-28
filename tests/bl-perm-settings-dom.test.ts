import { cleanup, click, input, loadTsx, render, update } from './helpers/dom.ts';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { createElement, type ComponentType } from 'react';
import { defaultConfig } from '../src/config/store.ts';
import { en } from '../web/src/i18n/en.ts';
import { setExplainLanguage } from '../web/src/i18n/index.ts';
import { ja } from '../web/src/i18n/ja.ts';

// 許可の刷新 第 1 弾 手順 8: Settings の「Permissions」。許可・先に聞く・断るの 3 つの一覧（決まりの書き方は、サーバーと同じ読み方で確かめる）と、製品ごとの「もう聞かない」の一覧。
// 古い 5 つの行（Run without asking / Always ask / Never run / Never touch / Outside these folders / Sites it may click without asking）は、画面から無い

interface SettingsProps { section: string | undefined; onClose: () => void; held: (() => void) | null; onReplay: () => void; onSaved: () => void; onProfile: () => void }

const { Settings } = await loadTsx<{ Settings: ComponentType<SettingsProps> }>('../web/src/ui/settings/Settings.tsx', import.meta.url);

type Json = Record<string, any>;
window.HTMLElement.prototype.scrollTo ??= () => undefined;
const realFetch = globalThis.fetch;

afterEach(async () => {
  await cleanup();
  globalThis.fetch = realFetch;
  setExplainLanguage('en');
  window.location.hash = '';
});

interface Sent { method: string; path: string; body: Json | null }

function serve(config: Json, rules: Json[] = []): Sent[] {
  const sent: Sent[] = [];
  let current = structuredClone(config);
  let items = [...rules];
  const view = () => ({ config: current, apiKeys: {}, configError: null, restartRequired: false, configPath: '/tmp/config.json' });
  globalThis.fetch = (async (path: string | URL | Request, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const url = String(path);
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Json : null;
    if (method !== 'GET') sent.push({ method, path: url, body });
    let out: unknown;
    if (url === '/api/settings' && method === 'GET') out = view();
    else if (url === '/api/settings' && method === 'PUT') { current = body!.config; out = { ...view(), models: [] }; }
    else if (url === '/api/models') out = { models: [], chatOrder: [] };
    else if (url === '/api/approval-rules' && method === 'GET') out = { items };
    else if (url.startsWith('/api/approval-rules/') && method === 'DELETE') { items = items.filter(r => `/api/approval-rules/${r.id}` !== url); out = { removed: 1 }; }
    return new Response(JSON.stringify(out ?? { error: 'not found' }), { status: out === undefined ? 404 : 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  return sent;
}

const settle = () => update(() => new Promise(resolve => setTimeout(resolve, 0)));
const props = (section: string): SettingsProps => ({ section, onClose: () => undefined, held: null, onReplay: () => undefined, onSaved: () => undefined, onProfile: () => undefined });
const blur = (el: Element | null | undefined) => update(() => { el?.dispatchEvent(new window.FocusEvent('focusout', { bubbles: true })); });
const buttons = (root: ParentNode, text: string) => [...root.querySelectorAll('button')].filter(b => b.textContent === text);
const chips = (container: ParentNode, row: string) => [...container.querySelectorAll(`[data-below="${row}"] .ui-set__chip code`)].map(code => code.textContent);
const field = (container: ParentNode, row: string) => container.querySelector<HTMLInputElement>(`[data-below="${row}"] input`);

async function open(section: string, config: Json = defaultConfig() as Json, rules: Json[] = []) {
  const sent = serve(config, rules);
  const { container } = await render(createElement(Settings, props(section)));
  await settle();
  await settle();
  return { container, sent };
}

async function addRule(container: HTMLElement, row: string, text: string) {
  const box = field(container, row);
  await input(box, text);
  await blur(box);
  await settle();
  await settle();
}

const rule = (over: Json): Json => ({ id: 1, project_id: 'p1', project_name: 'Shop', archived: false, kind: 'judge', tool: 'shell_run', shown: 'Run: npm install …', created_at: 1, ...over });

test('Settings › Permissions（DOM）: 許可・先に聞く・断るの 3 つの一覧と、製品ごとの「もう聞かない」の一覧が 1 つの区分に並ぶ。断るの一覧には、初めから触れないパスの決まりが入っている', async () => {
  const { container } = await open('permissions', defaultConfig() as Json, [rule({ id: 4 }), rule({ id: 5, project_id: 'p2', project_name: 'Old', archived: true, shown: 'Run: git push …' })]);
  assert.equal(container.querySelector('.bt-panel__title')?.textContent, 'Permissions');
  assert.deepEqual([...container.querySelectorAll('[data-row^="perm:"]')].map(row => row.getAttribute('data-row')), ['perm:allow', 'perm:ask', 'perm:deny']);
  assert.deepEqual([...container.querySelectorAll('[data-row^="perm:"] .bt-setting__title')].map(el => el.textContent), ['Allow without asking', 'Always ask', 'Never allow']);
  assert.deepEqual(chips(container, 'perm:allow'), []);
  assert.deepEqual(chips(container, 'perm:ask'), []);
  assert.deepEqual(chips(container, 'perm:deny'), ['file_read(~/.ssh)', 'file_write(~/.ssh)', 'file_read(~/.aws)', 'file_write(~/.aws)', 'file_read(~/.gnupg)', 'file_write(~/.gnupg)']);
  assert.match(container.querySelector('[data-perm-desc]')?.textContent ?? '', /shell_run\(git status \*\)/u);
  assert.equal(container.querySelector('[data-row="perm:ask"] .bt-setting__desc')?.textContent?.includes(en['ui.composer.modeNormal']), true);
  assert.deepEqual([...container.querySelectorAll('[data-rules-product] code')].map(c => c.textContent), ['Run: npm install …', 'Run: git push …'], '「もう聞かない」の一覧（製品ごと）');
  assert.deepEqual([...container.querySelectorAll('.bt-group__title')].map(el => el.textContent), ['Permission rules', "Don't ask again"]);
});

test('Settings › Permissions（DOM）: 「もう聞かない」の決まりは、Remove で消せる（DELETE のあと読み直す）。Skills & tools の区分には、もう出ない', async () => {
  const { container, sent } = await open('permissions', defaultConfig() as Json, [rule({ id: 4 }), rule({ id: 5, shown: 'Run: npm test …' })]);
  await click(buttons(container.querySelector('[data-row="rules:4"]')!, 'Remove')[0]);
  await settle();
  assert.deepEqual(sent.map(s => `${s.method} ${s.path}`), ['DELETE /api/approval-rules/4']);
  assert.deepEqual([...container.querySelectorAll('[data-rules-product] code')].map(c => c.textContent), ['Run: npm test …']);
  await cleanup();
  const skills = await open('skills', defaultConfig() as Json, [rule({ id: 4 })]);
  assert.equal(skills.container.querySelector('[data-rules-product]'), null);
  assert.ok(![...skills.container.querySelectorAll('.bt-group__title')].some(el => el.textContent === "Don't ask again"));
});

test('Settings › Permissions（DOM）: Allow に決まりを足すと、広がる確かめを出し、確かめたあとだけ tools.permissions.allow に保存する（ほかの一覧は触らない）', async () => {
  const { container, sent } = await open('permissions');
  await addRule(container, 'perm:allow', 'shell_run(git status *)');
  assert.equal(sent.length, 0, '確かめの前は保存しない');
  const widen = container.querySelector('[data-below="perm:allow"] .ui-set__widen');
  assert.ok(widen, '確かめの行が、その一覧の下に出る');
  assert.deepEqual([...widen.querySelectorAll('li')].map(li => li.textContent), [en['access.ruleAllow']('shell_run(git status *)')]);
  await click(buttons(widen, 'Confirm')[0]);
  await settle();
  await settle();
  const put = sent.at(-1);
  assert.equal(put?.method, 'PUT');
  assert.deepEqual(put?.body?.config.tools.permissions.allow, ['shell_run(git status *)']);
  assert.deepEqual(put?.body?.config.tools.permissions.deny, (defaultConfig() as Json).tools.permissions.deny);
  assert.deepEqual(put?.body?.config.tools.permissions.ask, []);
  assert.deepEqual(chips(container, 'perm:allow'), ['shell_run(git status *)']);
});

test('Settings › Permissions（DOM）: Cancel なら保存しない。コードを確かめずに動かす決まりには、確かめの行にその注意が付く', async () => {
  const { container, sent } = await open('permissions');
  await addRule(container, 'perm:allow', 'shell_run(npm test *)');
  const widen = container.querySelector('[data-below="perm:allow"] .ui-set__widen')!;
  assert.ok(widen.textContent?.includes(en['access.ruleAllowCode']), '注意の 1 文');
  await click(buttons(widen, 'Cancel')[0]);
  await settle();
  assert.equal(sent.length, 0);
  assert.equal(container.querySelector('.ui-set__widen'), null);
  assert.deepEqual(chips(container, 'perm:allow'), []);
});

test('Settings › Permissions（DOM）: 読めない決まりは、サーバーと同じ読み方で断り、行の下に理由を出す。確かめも保存も出さない', async () => {
  const { container, sent } = await open('permissions');
  for (const [row, text, reason] of [
    ['perm:allow', 'shell_run(git status', 'write it as tool(specifier)'],
    ['perm:ask', 'file_read(../x)', '.. is not allowed in a path'],
    ['perm:deny', 'web_fetch(example.com)', 'write domain:example.com'],
    ['perm:allow', '(x)', 'the tool name is not readable'],
  ] as const) {
    await addRule(container, row, text);
    const error = container.querySelector(`[data-below="${row}"] .ui-set__error`)?.textContent ?? '';
    assert.ok(error.startsWith('Not added. '), `${text}: ${error}`);
    assert.ok(error.includes(reason), `${text}: ${error}`);
    assert.equal(container.querySelector('.ui-set__widen'), null, `${text}: 確かめは出さない`);
  }
  assert.equal(sent.length, 0, '1 つも保存していない');
  assert.deepEqual(chips(container, 'perm:allow'), []);
});

test('Settings › Permissions（DOM）: Claude Code の書き方（Bash(git push:*)）も通る。同じ行の重ねては足さない', async () => {
  const { container, sent } = await open('permissions');
  await addRule(container, 'perm:ask', 'Bash(git push:*)');
  assert.equal(container.querySelector('[data-below="perm:ask"] .ui-set__error'), null);
  assert.equal(sent.at(-1)?.method, 'PUT', 'ask に足すのは狭くなる。確かめなしで保存');
  assert.deepEqual(sent.at(-1)?.body?.config.tools.permissions.ask, ['Bash(git push:*)']);
  const before = sent.length;
  await addRule(container, 'perm:ask', 'Bash(git push:*)');
  assert.equal(sent.length, before, '同じ行は足さない');
  assert.deepEqual(chips(container, 'perm:ask'), ['Bash(git push:*)']);
});

test('Settings › Permissions（DOM）: ask・deny から外すと広がる確かめを出し、確かめたあとだけ外す。deny に足す・allow から外すのは、確かめなしで保存する', async () => {
  const config = defaultConfig() as Json;
  config.tools.permissions.ask = ['shell_run(npm publish *)'];
  config.tools.permissions.allow = ['shell_run(git status *)'];
  const { container, sent } = await open('permissions', config);

  await click(container.querySelector('button[aria-label="Remove shell_run(npm publish *)"]'));
  await settle();
  await settle();
  const askWiden = container.querySelector('[data-below="perm:ask"] .ui-set__widen')!;
  assert.ok(askWiden, 'ask から外すと確かめ');
  assert.deepEqual([...askWiden.querySelectorAll('li')].map(li => li.textContent), [en['access.ruleAsk']('shell_run(npm publish *)')]);
  assert.equal(sent.length, 0);
  await click(buttons(askWiden, 'Confirm')[0]);
  await settle();
  await settle();
  assert.deepEqual(sent.at(-1)?.body?.config.tools.permissions.ask, []);

  await click(container.querySelector('button[aria-label="Remove file_read(~/.aws)"]'));
  await settle();
  await settle();
  const denyWiden = container.querySelector('[data-below="perm:deny"] .ui-set__widen')!;
  assert.deepEqual([...denyWiden.querySelectorAll('li')].map(li => li.textContent?.startsWith(en['access.ruleDeny']('file_read(~/.aws)'))), [true]);
  assert.ok(denyWiden.textContent?.includes(en['folders.confirm.denyBuiltin']), '初めから入っている断りの印');
  await click(buttons(denyWiden, 'Cancel')[0]);
  await settle();
  assert.equal(chips(container, 'perm:deny').includes('file_read(~/.aws)'), true, 'Cancel なら残る');

  const putsBefore = sent.length;
  await addRule(container, 'perm:deny', 'shell_run(rm -rf *)');
  assert.equal(sent.length, putsBefore + 1, 'deny に足すのは確かめなし');
  assert.ok(sent.at(-1)?.body?.config.tools.permissions.deny.includes('shell_run(rm -rf *)'));
  await click(container.querySelector('button[aria-label="Remove shell_run(git status *)"]'));
  await settle();
  await settle();
  assert.equal(container.querySelector('.ui-set__widen'), null, 'allow から外すのは確かめなし');
  assert.deepEqual(sent.at(-1)?.body?.config.tools.permissions.allow, []);
});

test('Settings › Permissions（DOM）: deny の outside_roots は書いて足せる（許可したフォルダの外を断る）。外すと、断る代わりに聞く確かめが出る', async () => {
  const { container, sent } = await open('permissions');
  await addRule(container, 'perm:deny', 'outside_roots');
  assert.equal(container.querySelector('.ui-set__widen'), null, '足すのは狭くなる');
  assert.ok(sent.at(-1)?.body?.config.tools.permissions.deny.includes('outside_roots'));
  await click(container.querySelector('button[aria-label="Remove outside_roots"]'));
  await settle();
  await settle();
  const widen = container.querySelector('[data-below="perm:deny"] .ui-set__widen')!;
  assert.deepEqual([...widen.querySelectorAll('li')].map(li => li.textContent), [en['access.outside']]);
});

test('Settings: 古い 5 つの行は Skills & tools・Folders・Browser のどこにも無い。Command timeout は残り、置き換えの案内の行が Permissions を開く', async () => {
  const gone = ['Run without asking', 'Never run', 'Never touch', 'Outside these folders', 'Sites it may click without asking'];
  for (const [section, link] of [['skills', 'shell:rules'], ['folders', 'folders:limits'], ['browser', 'browser:sites']] as const) {
    const { container } = await open(section);
    const text = container.textContent ?? '';
    for (const name of gone) assert.ok(!text.includes(name), `${section}: 「${name}」が残っている`);
    for (const row of ['shell:allow', 'shell:ask', 'shell:deny', 'folders:deny', 'folders:outside']) assert.equal(container.querySelector(`[data-row="${row}"]`), null, `${section}: ${row}`);
    assert.equal(container.querySelectorAll('.ui-set__list').length, 0, `${section}: 一覧の入力は無い（決まりは Permissions だけ）`);
    const pointer = container.querySelector(`[data-row="${link}"]`)!;
    assert.ok(pointer, `${section}: 案内の行`);
    await click(buttons(pointer, 'Open Permissions')[0]);
    assert.equal(window.location.hash, '#/settings/permissions', `${section}: Permissions を開く`);
    window.location.hash = '';
    await cleanup();
  }
  const { container } = await open('skills');
  assert.ok(container.querySelector('[data-row="shell:timeout"]'), 'Command timeout は残る');
  assert.equal(container.querySelector('[data-row="shell:timeout"] .bt-setting__title')?.textContent, 'Command timeout');
});

test('Settings: 左の一覧に Permissions がある（Skills & tools のすぐ下）。検索の語でも見つかり、古い鍵の説明の文は辞書に無い', async () => {
  const { container } = await open('models');
  const cats = [...container.querySelectorAll('[data-cat]')].map(el => el.getAttribute('data-cat'));
  assert.equal(cats[cats.indexOf('skills') + 1], 'permissions');
  const search = container.querySelector<HTMLInputElement>('input[type="search"]')!;
  await input(search, 'Allow without asking');
  await settle();
  assert.deepEqual([...container.querySelectorAll<HTMLElement>('[data-cat]')].filter(el => !el.hidden).map(el => el.getAttribute('data-cat')), ['permissions']);
  for (const key of ['ui.set.shell.allow', 'ui.set.shell.ask', 'ui.set.shell.deny', 'ui.set.folders.deny', 'ui.set.folders.outside', 'ui.set.browser.sites', 'ui.set.shell.allowDesc', 'ui.set.folders.denyDesc', 'ui.set.browser.sitesDesc']) assert.ok(!(key in en), `${key}: 古い行の文は無い`);
});

test('Settings › Permissions: 説明は日本語に切り替わる。Pending の「もう聞かない」の案内は、新しい置き場所を指す', async () => {
  const config = defaultConfig() as Json;
  config.ui = { ...config.ui, explainLanguage: 'ja' };
  const { container } = await open('permissions', config);
  assert.equal(container.querySelector('[data-perm-desc]')?.textContent, ja['ui.set.perm.desc']);
  assert.equal(container.querySelector('[data-row="perm:ask"] .bt-setting__desc')?.textContent, ja['ui.set.perm.askDesc']);
  assert.equal(container.querySelector('.bt-panel__title')?.textContent, 'Permissions', '名前は英語のまま');
  assert.match(en['ui.pending.rememberNote'], /Settings › Permissions › Don't ask again/u);
  assert.match(ja['ui.pending.rememberNote'], /Settings › Permissions › Don't ask again/u);
  assert.ok(!en['ui.pending.rememberNote'].includes('Skills & tools'));
});
