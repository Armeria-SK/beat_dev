import { cleanup, render } from './helpers/dom.ts';
import './helpers/dom-env.ts';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { createElement, type ComponentType } from 'react';
import type { Task } from '../web/src/api.ts';
import { loadTsx } from './helpers/dom.ts';

type Props = { task: Task; now: number; busy: ReadonlySet<string>; onRetry: (task: Task) => void };
const { FinishedItem } = await loadTsx<{ FinishedItem: ComponentType<Props> }>('../web/src/ui/screens/home-parts.tsx', import.meta.url);

afterEach(cleanup);

const failed = (extra: Partial<Task>): Task => ({ id: 't1', title: 'Build', status: 'failed', updated_at: 1, completed_at: 1, result_summary: null, ...extra }) as Task;

test('FinishedItem: a failed task has Retry, but a Build of an earlier plan (sealed) does not', async () => {
  const shown = async (task: Task) => (await render(createElement(FinishedItem, { task, now: 2, busy: new Set<string>(), onRetry: () => undefined } satisfies Props))).container.querySelectorAll('button').length;
  assert.equal(await shown(failed({})), 1);
  await cleanup();
  assert.equal(await shown(failed({ sealed: true })), 0);
});
