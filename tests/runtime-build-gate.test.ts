import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConfigError, defaultConfig, parseConfig } from '../src/config/store.ts';
import { RUNTIME_BACKGROUND_HEAD_OPEN, runtimeModelPlaceable } from '../src/shared/runtime-build.ts';
import { backgroundHead, backgroundHeadChoices, backgroundHeadKind, setBackgroundHead, setBackgroundOrder } from '../web/src/ui/settings/view.ts';
import { testConfig } from './helpers.ts';

// AR-11b-2: 外の実行役のモデルを Background の先頭に置く口。本物の Claude Code での確かめが済むまで閉じている（開けるのは src/shared/runtime-build.ts の 1 行）

type Json = Record<string, any>;

const config = (background: string[]): Json => {
  const c = defaultConfig() as Json;
  c.runtimes = [{ id: 'claude-code', kind: 'claude-code', enabled: true }, { id: 'codex', kind: 'codex', enabled: true }];
  c.models = [{ id: 'm1', provider: 'anthropic', model: 'm1' }, { id: 'm2', provider: 'anthropic', model: 'm2' }, { id: 'cc', runtime: 'claude-code', model: 'sonnet' }, { id: 'cx', runtime: 'codex', model: 'gpt' }];
  c.routing = { ...c.routing, chat: ['m1'], background };
  return c;
};

test('the gate: a runtime model may head the conversation always, and head Background only when the gate is open; never a later place or another route', () => {
  assert.equal(runtimeModelPlaceable('chat', 0, false), true);
  assert.equal(runtimeModelPlaceable('background', 0, false), false);
  assert.equal(runtimeModelPlaceable('background', 0, true), true);
  assert.equal(runtimeModelPlaceable('background', 1, true), false);
  assert.equal(runtimeModelPlaceable('chat', 1, true), false);
  for (const route of ['judge', 'scout', 'research']) assert.equal(runtimeModelPlaceable(route, 0, true), false, route);
  assert.equal(runtimeModelPlaceable('background', 0), RUNTIME_BACKGROUND_HEAD_OPEN, 'the default follows the one-line switch');
});

test('the gate is what the settings check uses: with it closed a runtime model at the Background head is refused', { skip: RUNTIME_BACKGROUND_HEAD_OPEN }, () => {
  const c = JSON.parse(JSON.stringify(testConfig()));
  c.runtimes = [{ id: 'claude-code', kind: 'claude-code', enabled: true }];
  c.models.push({ id: 'cc', runtime: 'claude-code', model: 'sonnet', vision: false });
  c.routing.background = ['cc', c.models[0].id];
  let problems: string[] = [];
  try { parseConfig(c); } catch (error) { assert.ok(error instanceof ConfigError); problems = [...error.problems]; }
  assert.ok(problems.some(text => text.startsWith('routing.background: Model "cc" runs through a runtime')), problems.join('\n'));
  c.routing.background = [c.models[0].id];
  assert.doesNotThrow(() => parseConfig(c), 'the same settings without the runtime head are fine');
});

test('Settings › Background (open gate): the head offers runtime models only when open; choosing one keeps the provider models after it, and the order list never moves it', () => {
  assert.deepEqual(backgroundHeadChoices(config([]), false), []);
  assert.deepEqual(backgroundHeadChoices(config([]), true), ['cc', 'cx']);
  const empty = setBackgroundHead(config([]), 'cc');
  assert.deepEqual(empty.routing.background, ['cc', 'm1', 'm2'], 'an empty (automatic) order is copied so reviews keep their provider models');
  assert.equal(backgroundHead(empty), 'cc');
  assert.equal(backgroundHeadKind(empty), 'claude-code');
  const swapped = setBackgroundHead(config(['cc', 'm2']), 'cx');
  assert.deepEqual(swapped.routing.background, ['cx', 'm2']);
  assert.equal(backgroundHeadKind(swapped), 'codex');
  assert.deepEqual(setBackgroundHead(config(['cc', 'm2']), '').routing.background, ['m2'], 'removing the head leaves the provider order');
  assert.deepEqual(setBackgroundOrder(config(['cc', 'm1', 'm2']), ['m2', 'm1']).routing.background, ['cc', 'm2', 'm1']);
  assert.deepEqual(setBackgroundOrder(config(['m1']), ['m2', 'm1']).routing.background, ['m2', 'm1']);
  assert.equal(backgroundHead(config(['m1', 'cc'])), '', 'only the head counts');
  assert.equal(backgroundHeadKind(config(['m1'])), null);
});
