import assert from 'node:assert/strict';
import { existsSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { browserSitesOf, denyPathsResolved, outsideRootsOf, shellPrefixesOf } from '../src/config/permissions.ts';
import type { AppConfig } from '../src/config/schema.ts';
import { ConfigError, ConfigStore, parseConfig } from '../src/config/store.ts';
import { dropLegacy } from '../src/config/legacy.ts';
import { resolvePaths } from '../src/paths.ts';
import { siteAllows } from '../src/tools/browser/sites.ts';
import { placePath, resolveConfigPath } from '../src/tools/hooks/scope.ts';
import { lexShell } from '../src/tools/hooks/shell-lex.ts';
import { compileRules, decideByRules, ruleErrors, type CallFacts } from '../src/tools/permission-rules.ts';
import { buildPolicy } from '../src/tools/policy.ts';
import { selfRunRig } from './helpers/self-run-rig.ts';
import { tempDir, testConfig } from './helpers.ts';

// 許可の刷新 第 1 弾 手順 7: 古い許可の鍵（tools.shell.allow/ask/deny・tools.deny・tools.outsideRoots・tools.browser.sites）を、同じ効き目で tools.permissions へ移す。
// 読み込みは止めない。移す前の設定ファイルの控えを 1 つ残す

const slash = (p: string): string => p.replaceAll('\\', '/');
const WINDOWS = process.platform === 'win32';

type Raw = Record<string, any>;

// 古い beat が書いた形の設定（tools.permissions が無く、古い鍵がある）
function legacyRaw(edit: (tools: Raw) => void = () => undefined): Raw {
  const raw = JSON.parse(JSON.stringify(testConfig())) as Raw;
  delete raw.tools.permissions;
  raw.tools.deny = ['~/.ssh', '~/.aws', '~/.gnupg'];
  raw.tools.outsideRoots = 'ask';
  raw.tools.shell = { ...raw.tools.shell, allow: [], ask: [], deny: [] };
  raw.tools.browser = { ...raw.tools.browser, sites: [] };
  edit(raw.tools);
  return raw;
}

function storeWith(t: { after: (fn: () => void | Promise<void>) => void }, raw: Raw): { store: ConfigStore; dir: string; file: string } {
  const dir = tempDir(t);
  const file = join(dir, 'config.json');
  writeFileSync(file, JSON.stringify(raw, null, 2));
  return { store: new ConfigStore(file), dir, file };
}

const shellFacts = (command: string): CallFacts => {
  const lexed = lexShell(command, 'bash');
  return { tool: 'shell_run', statements: lexed.ok ? lexed.statements : null };
};
const env = { windows: WINDOWS, home: homedir(), base: '/work/rooms' };

test('A-16 移し替え tools.shell.allow / ask / deny: shell_run の決まりになり、語の頭で比べるのは今までと同じ', t => {
  const { store } = storeWith(t, legacyRaw(tools => { tools.shell.allow = ['git status', 'npm test']; tools.shell.ask = ['npm publish']; tools.shell.deny = ['git push --force']; }));
  const config = store.load();
  assert.deepEqual(config.tools.permissions.allow, ['shell_run(git status *)', 'shell_run(npm test *)']);
  assert.deepEqual(config.tools.permissions.ask, ['shell_run(npm publish *)']);
  assert.deepEqual(config.tools.permissions.deny.filter(rule => rule.startsWith('shell_run')), ['shell_run(git push --force *)']);
  assert.deepEqual(shellPrefixesOf(config, 'allow'), ['git status', 'npm test']);
  assert.deepEqual(shellPrefixesOf(config, 'ask'), ['npm publish']);
  assert.deepEqual(shellPrefixesOf(config, 'deny'), ['git push --force']);
  for (const key of ['allow', 'ask', 'deny']) assert.equal(Object.hasOwn(config.tools.shell, key), false, `tools.shell.${key} は残らない`);
  const set = compileRules(config.tools.permissions);
  assert.equal(decideByRules(set, shellFacts('git status -s'), env)?.list, 'allow');
  assert.equal(decideByRules(set, shellFacts('npm publish --tag x'), env)?.list, 'ask');
  assert.equal(decideByRules(set, shellFacts('git push --force origin main'), env)?.list, 'deny');
  assert.equal(decideByRules(set, shellFacts('git status; git push --force'), env)?.list, 'deny', 'つないだ文のどれかが deny に当たれば断る');
});

test('A-16 移し替え tools.shell.deny: 実際の呼び出しで断り、ask は持ち主に聞く（見張りまで届く）', async t => {
  const r = selfRunRig(t, c => {
    const tools = c.tools as unknown as Raw;
    tools.shell.deny = ['git push --force'];
    tools.shell.ask = ['npm publish'];
    tools.shell.allow = ['git status'];
    delete tools.permissions;
  });
  const denied = await r.call('shell_run', { command: 'git push --force origin main' });
  assert.equal(denied.decision, 'deny', denied.output.content);
  const asked = await r.call('shell_run', { command: 'npm publish' });
  assert.equal(asked.decidedBy, 'pending', asked.output.content);
  assert.equal(r.pending.list({ status: 'waiting' }).length, 1);
  const allowed = await r.call('shell_run', { command: 'git status' });
  assert.equal(allowed.decision, 'allow', `${allowed.decidedBy}: ${allowed.output.content}`);
  assert.deepEqual(r.ran, ['git status']);
});

test('A-16 移し替え tools.shell: 今の書き方で書けない ask・deny の行は、書ける頭の語まで（断る・聞く側に倒す）。allow は書けなければ移さない', t => {
  const { store } = storeWith(t, legacyRaw(tools => {
    tools.shell.deny = ['rm *', 'curl | sh', '"quoted"', '*'];
    tools.shell.ask = ['git push "x"'];
    tools.shell.allow = ['npm run build'];
  }));
  const config = store.load();
  assert.deepEqual(shellPrefixesOf(config, 'deny'), ['rm', 'curl']);
  assert.deepEqual(shellPrefixesOf(config, 'ask'), ['git push']);
  assert.deepEqual(shellPrefixesOf(config, 'allow'), ['npm run build']);
  assert.ok(store.rewritten.some(line => line.includes('"*"') && line.includes('not carried over')), store.rewritten.join('\n'));
  assert.ok(store.rewritten.some(line => line.includes('"rm *"') && line.includes('covers every command starting with them')), store.rewritten.join('\n'));
  assert.deepEqual(ruleErrors(config.tools.permissions), []);
});

test('A-16 移し替え tools.shell.allow: 古い allow だった行は広げない（書けない形の行は allow に移さない）', t => {
  const { store } = storeWith(t, legacyRaw(tools => { tools.shell.allow = ['git status', 'git "log"', 'rm *', '']; }));
  const config = store.load();
  assert.deepEqual(config.tools.permissions.allow, ['shell_run(git status *)']);
});

test('A-16 移し替え tools.deny: 同じパスを file_read・file_write の deny にする。相対はデータのフォルダから数えた絶対パスにして、.. も通る。古い数え方（resolveConfigPath(p, データのフォルダ)）と同じパスになる', t => {
  const abs = join(tempDir(t), 'abs-secret');
  const entries = ['~/private', abs, 'rel/secret', '../beside/x', '~/a/../b'];
  const { store, dir } = storeWith(t, legacyRaw(tools => { tools.deny = entries; }));
  const config = store.load();
  const old = entries.map(p => resolveConfigPath(p, dir));
  const now = denyPathsResolved(config, join(dir, 'some-other-base'));
  assert.deepEqual([...now].sort(), [...old].sort(), '今までの断るパスと同じ');
  assert.deepEqual(ruleErrors(config.tools.permissions), [], '.. を含む行があっても、設定は断られない');
  assert.equal(Object.hasOwn(config.tools, 'deny'), false);
  // シェルの見張りの断り（ScopePolicy.deny）に入っていて、中のファイルは触れない
  const paths = resolvePaths(dir);
  const policy = buildPolicy(config, paths);
  for (const p of old) assert.ok(policy.deny.includes(p), `${p} が断るパスに入っている`);
  assert.equal(placePath(join(dir, 'rel', 'secret', 'key.txt'), policy).kind, 'deny');
  assert.equal(placePath(join(dirname(dir), 'beside', 'x', 'y'), policy).kind, 'deny');
  assert.notEqual(placePath(join(dir, 'rel', 'public', 'k.txt'), policy).kind, 'deny');
  assert.ok(store.rewritten.some(line => line.startsWith('tools.deny "rel/secret"')), store.rewritten.join('\n'));
});

test('A-16 移し替え tools.deny: 書かれていない設定は、今までの既定（~/.ssh・~/.aws・~/.gnupg）の断りが効く', async t => {
  // deny の一覧に別の行（shell の deny・outside_roots）が足されても、既定の 3 つは消えない
  const raw = legacyRaw(tools => { delete tools.deny; tools.shell.allow = ['git status']; tools.shell.deny = ['git push']; tools.outsideRoots = 'deny'; });
  const { store, dir } = storeWith(t, raw);
  const config = store.load();
  for (const folder of ['.ssh', '.aws', '.gnupg']) {
    assert.ok(config.tools.permissions.deny.includes(`file_read(~/${folder})`), folder);
    assert.ok(config.tools.permissions.deny.includes(`file_write(~/${folder})`), folder);
    assert.ok(denyPathsResolved(config, dir).includes(resolveConfigPath(`~/${folder}`, dir)), folder);
    assert.equal(placePath(join(homedir(), folder, 'id_rsa'), buildPolicy(config, resolvePaths(dir))).kind, 'deny', `~/${folder} の中は読み書きできない`);
  }
  // 古い鍵が何も無い新しい設定も同じ
  const fresh = parseConfig(testConfig());
  assert.deepEqual(denyPathsResolved(fresh, dir).sort(), ['.ssh', '.aws', '.gnupg'].map(f => resolveConfigPath(`~/${f}`, dir)).sort());
  // 見張りまで届く: シェルで ~/.ssh を読もうとすると断る
  const r = selfRunRig(t, c => { const tools = c.tools as unknown as Raw; delete tools.permissions; tools.deny = ['~/.ssh', '~/.aws', '~/.gnupg']; });
  const out = await r.call('shell_run', { command: `cat "${slash(join(homedir(), '.ssh', 'config'))}"` });
  assert.equal(out.decision, 'deny', `${out.decidedBy}: ${out.output.content.slice(0, 300)}`);
  assert.deepEqual(r.ran, []);
});

test('A-16 移し替え tools.deny: 空の一覧は、持ち主が既定を外した選びとして残す（既定を戻さない）', t => {
  const { store } = storeWith(t, legacyRaw(tools => { tools.deny = []; }));
  const config = store.load();
  assert.deepEqual(config.tools.permissions.deny, []);
  assert.deepEqual(denyPathsResolved(config, '/x'), []);
});

test('A-16 移し替え tools.outsideRoots: "deny" は deny の outside_roots 1 行、"ask" は何も足さない', async t => {
  const denied = storeWith(t, legacyRaw(tools => { tools.outsideRoots = 'deny'; })).store.load();
  assert.ok(denied.tools.permissions.deny.includes('outside_roots'));
  assert.equal(outsideRootsOf(denied), 'deny');
  const asked = storeWith(t, legacyRaw(tools => { tools.outsideRoots = 'ask'; })).store.load();
  assert.equal(asked.tools.permissions.deny.includes('outside_roots'), false);
  assert.equal(outsideRootsOf(asked), 'ask');
  // 見張りまで届く: 作業フォルダの外のファイルをシェルで読むと、deny は断り、ask は断らない
  const outsideOf = (ws: string): string => slash(join(dirname(dirname(ws)), 'outside.txt'));
  const strict = selfRunRig(t, c => { const tools = c.tools as unknown as Raw; delete tools.permissions; tools.outsideRoots = 'deny'; });
  const out = await strict.call('shell_run', { command: `cat "${outsideOf(strict.ws)}"` });
  assert.equal(out.decision, 'deny', `${out.decidedBy}: ${out.output.content.slice(0, 300)}`);
  const lax = selfRunRig(t, c => { const tools = c.tools as unknown as Raw; delete tools.permissions; tools.outsideRoots = 'ask'; });
  const kept = await lax.call('shell_run', { command: `cat "${outsideOf(lax.ws)}"` });
  assert.notEqual(kept.decision, 'deny', `${kept.decidedBy}: ${kept.output.content.slice(0, 300)}`);
});

test('A-16 移し替え tools.browser.sites: browser_act(domain:…) の allow になり、サイトの比べ方は今までと同じ', t => {
  const { store } = storeWith(t, legacyRaw(tools => { tools.browser.sites = ['example.com', '=docs.example.org']; }));
  const config = store.load();
  assert.deepEqual(config.tools.permissions.allow, ['browser_act(domain:example.com)', 'browser_act(domain:=docs.example.org)']);
  assert.deepEqual(browserSitesOf(config), ['example.com', '=docs.example.org']);
  assert.equal(siteAllows(browserSitesOf(config), 'https://shop.example.com/a'), true);
  assert.equal(siteAllows(browserSitesOf(config), 'https://docs.example.org/a'), true);
  assert.equal(siteAllows(browserSitesOf(config), 'https://api.docs.example.org/a'), false, '=docs.example.org はそのホストだけ');
  assert.equal(siteAllows(browserSitesOf(config), 'https://other.example.net/a'), false);
  assert.equal(Object.hasOwn(config.tools.browser, 'sites'), false);
});

test('A-16 読み込みは止まらない: 書けない・変な行が混じる古い設定でも読めて、移せなかった行は記録に残る', t => {
  const { store } = storeWith(t, legacyRaw(tools => {
    tools.shell.allow = ['git "x"', '', 5, 'git status'];
    tools.shell.deny = ['rm *', null, '$X y'];
    tools.shell.ask = 'not a list';
    tools.deny = ['', 7, '../far/../x', 'ok/path'];
    tools.outsideRoots = 'sideways';
    tools.browser.sites = ['not a host', 'ex.com', 3];
  }));
  const config = store.load();
  assert.deepEqual(ruleErrors(config.tools.permissions), []);
  assert.ok(config.tools.permissions.allow.includes('shell_run(git status *)'));
  assert.ok(config.tools.permissions.allow.includes('browser_act(domain:ex.com)'));
  assert.equal(config.tools.permissions.allow.some(rule => rule.includes('not a host')), false);
  assert.ok(store.rewritten.some(line => line.includes('"not a host"') && line.includes('not carried over')), store.rewritten.join('\n'));
  assert.equal(outsideRootsOf(config), 'ask', '読めない値は deny にしない（今までも "deny" と書かれたときだけ）');
});

test('A-16 読み込みは止まらない: 古い鍵の入った設定が、ほかの理由で断られても、移す前の控えは残る', t => {
  const raw = legacyRaw(tools => { tools.shell.allow = ['git status']; });
  raw.routing.chat = ['no-such-model'];
  const { store, file } = storeWith(t, raw);
  assert.throws(() => store.load(), ConfigError);
  assert.ok(existsSync(`${file}.pre-permissions.bak`));
});

test('A-16 控え: 移す前の設定ファイルの控え（.pre-permissions.bak）を 1 つ残し、あとの読み込みでは上書きしない。古い鍵が無い設定では作らない', t => {
  const raw = legacyRaw(tools => { tools.shell.allow = ['git status']; });
  const { store, file } = storeWith(t, raw);
  const original = readFileSync(file, 'utf8');
  store.load();
  assert.equal(readFileSync(`${file}.pre-permissions.bak`, 'utf8'), original, '控えは移す前のとおり');
  assert.equal(readFileSync(file, 'utf8'), original, '読み込みでは設定ファイルを書き換えない');
  raw.tools.shell.allow = ['git status', 'npm test'];
  writeFileSync(file, JSON.stringify(raw, null, 2));
  const later = new Date(Date.now() + 5000);
  utimesSync(file, later, later);
  assert.deepEqual(store.load().tools.permissions.allow, ['shell_run(git status *)', 'shell_run(npm test *)']);
  assert.equal(readFileSync(`${file}.pre-permissions.bak`, 'utf8'), original, '控えは最初の 1 回のまま');
  const clean = storeWith(t, JSON.parse(JSON.stringify(testConfig())));
  clean.store.load();
  assert.equal(existsSync(`${clean.file}.pre-permissions.bak`), false, '古い鍵が無ければ控えは作らない');
});

test('A-16 保存: 移したあとで保存すると、古い鍵は書き戻されず、読み直しても同じ', t => {
  const { store, file } = storeWith(t, legacyRaw(tools => { tools.shell.allow = ['git status']; tools.deny = ['~/private']; tools.browser.sites = ['example.com']; }));
  const config = store.load();
  store.save(config);
  const written = JSON.parse(readFileSync(file, 'utf8')) as Raw;
  for (const key of ['deny', 'outsideRoots']) assert.equal(Object.hasOwn(written.tools, key), false, key);
  for (const key of ['allow', 'ask', 'deny']) assert.equal(Object.hasOwn(written.tools.shell, key), false, `shell.${key}`);
  assert.equal(Object.hasOwn(written.tools.browser, 'sites'), false);
  assert.deepEqual(new ConfigStore(file).load().tools.permissions, config.tools.permissions);
});

test('A-16 dropLegacy: 移し替えは 1 回で済み（もう一度かけても同じ）、データのフォルダが分からないときの相対 .. は移さずに記録する', () => {
  const raw = legacyRaw(tools => { tools.deny = ['../x', 'rel/y', '~/z']; tools.shell.deny = ['git push']; });
  const first = dropLegacy(raw);
  const again = dropLegacy(first.config);
  assert.deepEqual(again.rewritten, []);
  assert.deepEqual((again.config as AppConfig).tools.permissions, (first.config as AppConfig).tools.permissions);
  const permissions = (first.config as AppConfig).tools.permissions;
  assert.ok(permissions.deny.includes('file_read(rel/y)'), '相対のまま（データのフォルダが分からないので、決まりの数え方になる）');
  assert.equal(permissions.deny.some(rule => rule.includes('../x')), false);
  assert.ok(first.rewritten.some(line => line.startsWith('tools.deny "../x"') && line.includes('not carried over')), first.rewritten.join('\n'));
  assert.ok(permissions.deny.includes('shell_run(git push *)'));
});
