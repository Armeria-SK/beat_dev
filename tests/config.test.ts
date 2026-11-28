import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { ConfigError, ConfigStore, defaultConfig, parseConfig } from '../src/config/store.ts';
import { tempDir, testConfig } from './helpers.ts';

test('設定ファイルが無ければ既定値で作る', t => {
  const path = join(tempDir(t), 'config.json');
  const config = new ConfigStore(path).load();
  assert.equal(config.server.host, '127.0.0.1');
  assert.ok(existsSync(path));
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), config);
});

test('保存した内容を読み直せる', t => {
  const store = new ConfigStore(join(tempDir(t), 'config.json'));
  const config = store.load();
  config.timezone = 'UTC';
  store.save(config);
  assert.equal(new ConfigStore(store.path).load().timezone, 'UTC');
});

test('JSON として壊れていたら .bak に退避し、上書きせずにエラーにする', t => {
  const path = join(tempDir(t), 'config.json');
  writeFileSync(path, '{ broken');
  assert.throws(() => new ConfigStore(path).load(), ConfigError);
  assert.equal(readFileSync(`${path}.bak`, 'utf8'), '{ broken');
  assert.equal(readFileSync(path, 'utf8'), '{ broken');
});

test('省略した項目には既定値が入る', () => {
  const raw = { version: 1, server: {}, routing: {} };
  const config = parseConfig(raw);
  assert.equal(config.server.port, 4777);
  assert.deepEqual(config.routing.chat, []);
  assert.equal(config.timezone, 'Asia/Tokyo');
});

test('形式の誤りは場所つきで返す', () => {
  const raw = { ...defaultConfig(), server: { host: '127.0.0.1', port: 'x' } };
  assert.throws(() => parseConfig(raw), (e: unknown) => e instanceof ConfigError && e.problems.some(p => p.includes('/server/port')));
});

test('整合性の問題をまとめて返す', () => {
  const config = testConfig();
  config.models.push({ ...config.models[0]!, provider: 'nope' });
  config.models.push({ id: 'local2', provider: 'local', model: 'x', maxOutputTokens: 8192, vision: false });
  config.routing.chat = ['missing'];
  config.providers.push({ id: 'remote', kind: 'openai_compatible', baseUrl: 'http://192.168.1.10:8000/v1', apiKeyEnv: 'REMOTE_KEY', maxParallel: 1, timeoutMs: 60_000 });
  assert.throws(() => parseConfig(config), (e: unknown) => {
    const problems = (e as ConfigError).problems.join('\n');
    return /is duplicated/.test(problems) && !/contextLength is required/.test(problems) && /routing\.chat/.test(problems) && /Use https for connections that use an API key/.test(problems);
  });
});

test('キーを使わないローカルネットワークの http は許す', () => {
  const config = testConfig();
  config.providers.push({ id: 'lan', kind: 'openai_compatible', baseUrl: 'http://192.168.1.10:1234/v1', server: 'lmstudio', maxParallel: 1, timeoutMs: 60_000 });
  assert.doesNotThrow(() => parseConfig(config));
});

test('apiKeyEnv の無い Anthropic も ANTHROPIC_API_KEY を使うので、この PC の外の http は断る（この PC の中の http は通す）', () => {
  const outside = testConfig();
  outside.providers.push({ id: 'proxy', kind: 'anthropic', baseUrl: 'http://192.168.1.5:8080', maxParallel: 1, timeoutMs: 60_000 });
  assert.throws(() => parseConfig(outside), (e: unknown) => /providers\.proxy\.baseUrl: Use https for connections that use an API key/.test((e as ConfigError).problems.join('\n')));
  const loopback = testConfig();
  loopback.providers.push({ id: 'proxy', kind: 'anthropic', baseUrl: 'http://127.0.0.1:8080', maxParallel: 1, timeoutMs: 60_000 });
  assert.doesNotThrow(() => parseConfig(loopback));
});

test('contextLength が必要な長さより小さくても保存は止めない（使う前の確認で知らせる）', () => {
  const config = testConfig();
  config.models[2]!.contextLength = 16384; // 必要な長さより小さい
  assert.doesNotThrow(() => parseConfig(config));
});

test('動いている途中でファイルが不正になっても、直前の正しい設定で動き続ける', t => {
  const store = new ConfigStore(join(tempDir(t), 'config.json'));
  const good = store.current();
  writeFileSync(store.path, JSON.stringify({ ...good, server: { ...good.server, port: 'x' } }));
  const now = store.current();
  assert.equal(now.server.port, good.server.port);
  assert.ok(store.lastError);
  store.save(good);
  assert.equal(store.lastError, undefined);
});

test('保存のたびに前の版を .bak に残す', t => {
  const store = new ConfigStore(join(tempDir(t), 'config.json'));
  const config = store.load();
  config.timezone = 'UTC';
  store.save(config);
  assert.equal(JSON.parse(readFileSync(`${store.path}.bak`, 'utf8')).timezone, 'Asia/Tokyo');
});

test('$schema キーは受け付ける', () => {
  assert.doesNotThrow(() => parseConfig({ ...defaultConfig(), $schema: './config.schema.json' }));
});

test('初期値にはモデルが無く、チャットも裏方の順番も空。プロバイダの接続先は残す', t => {
  const path = join(tempDir(t), 'config.json');
  const config = new ConfigStore(path).load();
  assert.deepEqual(config.models, []);
  assert.deepEqual(config.routing, { chat: [], background: [], retriesPerModel: 2 });
  assert.deepEqual(config.providers.map(p => p.id), ['anthropic']);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).models, [], '書き出した設定ファイルにも見本のモデルは入らない');
  assert.doesNotThrow(() => parseConfig(defaultConfig()), 'モデルが 0 個の設定は、そのまま検証を通る');
});

test('起動: 知らない引数（位置の引数・知らないオプション）では起動せず、Could not start: の 1 行と終了コード 1', t => {
  const cases: Array<[string[], RegExp]> = [
    [['check'], /^Could not start: TypeError \[ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL\]: [^\n]*'check'[^\n]*\n$/u],
    [['--foo'], /^Could not start: TypeError \[ERR_PARSE_ARGS_UNKNOWN_OPTION\]: [^\n]*'--foo'[^\n]*\n$/u],
    [['--data-dir', '--foo'], /^Could not start: TypeError \[ERR_PARSE_ARGS_INVALID_OPTION_VALUE\]: [^\n]*'--data-dir'[^\n]*\n$/u],
  ];
  for (const [extra, stderr] of cases) {
    const dir = tempDir(t);
    mkdirSync(dir, { recursive: true });
    // 引数を読み違えて起動へ進んでも、待ち受けの前に設定の誤り（ループバックでない host）で止まるようにしておく（試験がポートを開かないため）
    const config = JSON.stringify({ ...defaultConfig(), server: { host: '0.0.0.0', port: 4777 } });
    writeFileSync(join(dir, 'config.json'), config);
    const run = spawnSync(process.execPath, ['src/main.ts', ...extra, '--data-dir', dir], { cwd: new URL('..', import.meta.url), encoding: 'utf8', timeout: 30_000 });
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, stderr);
    assert.equal(run.stdout, '', `${extra[0]}: 起動のログを出さない`);
    assert.deepEqual(readdirSync(dir), ['config.json'], `${extra[0]}: DB も作らない（設定を読む手前で止まる）`);
  }
});

test('起動: --data-dir は今までどおり読み、そのフォルダの設定と DB を使う（ループバックでない host なら待ち受けの前に止まる）', t => {
  const dir = tempDir(t);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ ...defaultConfig(), server: { host: '0.0.0.0', port: 4777 } }));
  const run = spawnSync(process.execPath, ['src/main.ts', '--data-dir', dir], { cwd: new URL('..', import.meta.url), encoding: 'utf8', timeout: 30_000 });
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /^Settings error: Set server\.host to a loopback address such as 127\.0\.0\.1 \(it is 0\.0\.0\.0 now\)[^\n]*\n$/u);
  assert.equal(existsSync(join(dir, 'beat.db')), true, '指定したフォルダに DB を作った（--data-dir を使った）');
});

test('記憶の古い上限の項目（userMaxChars / notesMaxChars）は、書いてあっても読めて、初期値にはもう書かない', () => {
  assert.deepEqual(Object.keys(defaultConfig().memory).sort(), ['review', 'reviewIdleMinutes']);
  const old = parseConfig({ version: 1, server: {}, routing: {}, memory: { userMaxChars: 2000, notesMaxChars: 3000, review: false } });
  assert.equal(old.memory.review, false);
  assert.equal(old.memory.userMaxChars, 2000, '読めるが、使わない');
  assert.equal(old.memory.notesMaxChars, 3000);
  const fresh = parseConfig({ version: 1, server: {}, routing: {} });
  assert.equal(fresh.memory.userMaxChars, undefined, '書かなければ補わない');
  assert.equal(fresh.memory.reviewIdleMinutes, 30);
});

function issuesOf(raw: unknown): { problems: readonly string[]; issues: ReadonlyArray<{ path: string; message: string }> } {
  try { parseConfig(raw); } catch (error) {
    assert.ok(error instanceof ConfigError);
    return { problems: error.problems, issues: error.issues };
  }
  assert.fail('問題が見つからなかった');
}

test('内容の問題は ID で書いた場所（path）つきで返し、文（problems）は今までと同じ', () => {
  const config = testConfig();
  config.providers.push({ id: 'local', kind: 'openai_compatible', baseUrl: 'http://127.0.0.1:11434/v1', maxParallel: 1, timeoutMs: 60_000 });
  config.providers.push({ id: 'oa', kind: 'openai_compatible', maxParallel: 1, timeoutMs: 60_000 });
  config.providers.push({ id: 'remote', kind: 'openai_compatible', baseUrl: 'http://192.168.1.10:8000/v1', apiKeyEnv: 'REMOTE_KEY', maxParallel: 1, timeoutMs: 60_000 });
  config.models.push({ ...config.models[0]! });
  config.models.push({ id: 'orphan', provider: 'nope', model: 'x', maxOutputTokens: 1024, vision: false });
  config.models.push({ id: 'no-ctx', provider: 'local', model: 'x', maxOutputTokens: 1024, vision: false });
  config.models.push({ id: 'too-big', provider: 'local', model: 'x', contextLength: 8192, maxOutputTokens: 8192, vision: false });
  config.routing.chat = ['missing'];
  config.tools.permissions.allow = ['shell_run(npm test)', 'shell_run(npm test; rm -rf .)'];
  config.server.origins = ['http://a.example/path'];
  const { problems, issues } = issuesOf(config);

  const paths = issues.map(i => i.path);
  for (const path of [
    'providers.local.id', 'providers.oa.baseUrl', 'providers.remote.baseUrl', 'models.claude-sonnet.id', 'models.orphan.provider',
    'models.too-big.maxOutputTokens', 'routing.chat', 'tools.permissions', 'server.origins',
  ]) assert.ok(paths.includes(path), `${path} が無い: ${paths.join(', ')}`);
  assert.ok(!paths.includes('models.no-ctx.contextLength'), 'contextLength は書かなくてよい（model-auto）');
  assert.equal(issues.length, problems.length, '文と同じ数');
  issues.forEach((issue, i) => assert.ok(problems[i]!.endsWith(issue.message), `${issue.path}: 文の後ろが message と同じ`));
  assert.ok(problems.includes('routing.chat: Model "missing" does not exist'), '文は今までと同じ');
  assert.ok(problems.includes('providers.oa: OpenAI-compatible providers need a baseUrl'));
  assert.ok(problems.includes('models.orphan: Provider "nope" does not exist'));
  assert.equal(issues.find(i => i.path === 'models.orphan.provider')!.message, 'Provider "nope" does not exist');
});

test('形式の誤りの番号（/models/0/...）はサーバーが ID に直す。一覧でない場所はそのまま点で結ぶ', () => {
  const config = testConfig();
  const raw = JSON.parse(JSON.stringify(config));
  raw.models[2].contextLength = 'many';
  raw.providers[1].timeoutMs = 'soon';
  raw.server = { host: '127.0.0.1', port: 'x' };
  raw.routing.chat = [5];
  const { problems, issues } = issuesOf(raw);
  assert.ok(problems.some(p => p.startsWith('/models/2/contextLength: ')), '文は今までと同じ番号の形');
  const paths = issues.map(i => i.path);
  assert.ok(paths.includes('models.local.contextLength'), paths.join(', '));
  assert.ok(paths.includes('providers.local.timeoutMs'), paths.join(', '));
  assert.ok(paths.includes('server.port'), paths.join(', '));
  assert.ok(paths.includes('routing.chat.0'), '一覧でない配列は番号のまま');
  assert.equal(issues.find(i => i.path === 'models.local.contextLength')!.message, problems.find(p => p.startsWith('/models/2/contextLength: '))!.slice('/models/2/contextLength: '.length));
});

test('番号が指す項目に id が無い・一覧の形が壊れているときは、番号のままにする（落ちない）', () => {
  const raw = JSON.parse(JSON.stringify(testConfig()));
  raw.models.push({ provider: 'local', model: 'x', maxOutputTokens: 1024, vision: false });
  const paths = issuesOf(raw).issues.map(i => i.path);
  assert.ok(paths.some(p => p === 'models.3.id' || p.startsWith('models.3')), paths.join(', '));
  const broken = issuesOf({ ...JSON.parse(JSON.stringify(testConfig())), models: 'none' });
  assert.ok(broken.issues.length > 0 && broken.issues.every(i => typeof i.path === 'string' && typeof i.message === 'string'));
});

test('ConfigError に issues が渡されなければ、文（場所: 内容）から作る', () => {
  const error = new ConfigError('x', ['models.a: 内容', '/server/port: bad', '場所の無い文']);
  assert.deepEqual(error.issues, [
    { path: 'models.a', message: '内容' }, { path: '/server/port', message: 'bad' }, { path: '', message: '場所の無い文' },
  ]);
  assert.deepEqual(new ConfigError('y').issues, []);
});

test('tools.agent: 既定は無効・タスクから使わない・1 回に 3 本・600 秒。範囲外と未知のキーは断る（T-43）', () => {
  const withAgent = (agent: unknown) => ({ ...JSON.parse(JSON.stringify(testConfig())), tools: { agent } });
  const d = defaultConfig().tools.agent;
  assert.deepEqual(d, { enabled: false, inTasks: false, maxPerRun: 3, timeoutSec: 600 });
  assert.deepEqual(parseConfig({ version: 1, server: {}, routing: {} }).tools.agent, d, '書かない設定でも既定が入る');
  assert.deepEqual(parseConfig(withAgent({ enabled: true })).tools.agent, { ...d, enabled: true });
  for (const ok of [1, 5]) assert.equal(parseConfig(withAgent({ maxPerRun: ok })).tools.agent.maxPerRun, ok);
  for (const ok of [60, 3600]) assert.equal(parseConfig(withAgent({ timeoutSec: ok })).tools.agent.timeoutSec, ok);
  const bad: Array<[string, unknown]> = [['tools.agent.maxPerRun', { maxPerRun: 0 }], ['tools.agent.maxPerRun', { maxPerRun: 6 }], ['tools.agent.timeoutSec', { timeoutSec: 59 }], ['tools.agent.timeoutSec', { timeoutSec: 3601 }], ['tools.agent.enabled', { enabled: 'yes' }], ['tools.agent', { depth: 2 }]];
  for (const [path, value] of bad) {
    assert.throws(() => parseConfig(withAgent(value)), (e: unknown) => e instanceof ConfigError && e.issues.some(i => i.path.startsWith(path)), JSON.stringify(value));
  }
});
test('model-auto: OpenAI 互換のモデルも contextLength なしで保存できる。両方書いてあって maxOutputTokens >= contextLength なら今どおり断る', () => {
  const config = testConfig();
  delete config.models[2]!.contextLength;
  assert.doesNotThrow(() => parseConfig(config));
  const both = testConfig();
  both.models[2]!.contextLength = 8192;
  both.models[2]!.maxOutputTokens = 8192;
  assert.throws(() => parseConfig(both), (e: unknown) => /models\.local: maxOutputTokens is equal to or larger than the context length/.test((e as ConfigError).problems.join('\n')));
  const onlyOut = testConfig();
  delete onlyOut.models[2]!.contextLength;
  onlyOut.models[2]!.maxOutputTokens = 100_000;
  assert.doesNotThrow(() => parseConfig(onlyOut), '長さを書いていなければ比べない');
});

// 手で直した・PowerShell 5.1 の Set-Content -Encoding utf8 で書いた設定ファイルは、先頭に BOM（U+FEFF）が付く。JSON としては読めないので、外してから読む
test('A4: BOM つきの設定ファイルも、BOM なしと同じ設定として読める（.bak に退避もしない）', t => {
  const dir = tempDir(t);
  const body = JSON.stringify({ version: 1, timezone: 'UTC', server: { port: 4801 }, routing: {} }, null, 2);
  const plain = join(dir, 'plain.json');
  const bom = join(dir, 'bom.json');
  writeFileSync(plain, body);
  writeFileSync(bom, `\uFEFF${body}`);
  const expected = new ConfigStore(plain).load();
  const loaded = new ConfigStore(bom).load();
  assert.deepEqual(loaded, expected);
  assert.equal(loaded.timezone, 'UTC');
  assert.equal(loaded.server.port, 4801);
  assert.equal(existsSync(`${bom}.bak`), false, '壊れた扱いにしない');
  assert.equal(readFileSync(bom, 'utf8'), `\uFEFF${body}`, '読むだけでは書き換えない');
});

test('A4: BOM つきの設定ファイルに hook を足せる。書き出しは今のまま（BOM なし）', t => {
  const path = join(tempDir(t), 'config.json');
  const store = new ConfigStore(path);
  writeFileSync(path, `\uFEFF${JSON.stringify(store.load(), null, 2)}`);
  const second = new ConfigStore(path);
  second.appendPreToolHook({ matcher: 'shell', builtin: 'protect-files', always: ['.github/workflows/**'] });
  const written = readFileSync(path, 'utf8');
  assert.notEqual(written.charCodeAt(0), 0xFEFF, '書き出しに BOM は付けない');
  assert.equal(JSON.parse(written).tools.hooks.preToolUse.length, 1);
  assert.equal(second.load().tools.hooks.preToolUse.length, 1);
});

test('A4: BOM のあとが壊れていれば、今までどおり .bak に退避してエラーにする', t => {
  const path = join(tempDir(t), 'config.json');
  writeFileSync(path, '\uFEFF{ broken');
  assert.throws(() => new ConfigStore(path).load(), ConfigError);
  assert.equal(readFileSync(`${path}.bak`, 'utf8'), '\uFEFF{ broken');
});
