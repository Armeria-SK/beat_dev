// 外の実行役の Build のタスクに渡す、beat 自身の道具（AR-11b）。実行役自身の道具は読むだけにし、書く・コマンドはここの道具だけ。
// 道具の中身は beat の道具の登録の側が動かす（呼ぶ側が渡す call は、API のモデルの Build と同じ文脈・同じ runToolCall の道）。ここが持つのは次の 3 つだけ:
//  - 渡す道具の組と形（API のモデルの Build の組から、提供元の実行の中の状態に頼る道具を外し、形は TypeBox をそのまま JSON Schema にする）
//  - 1 回の実行の中では、呼び出しを 1 つずつ動かす（A8）
//  - task_complete は受け取るだけにして、関門は実行役の返事が終わってから beat が動かす。終え方が決まったあとの呼び出しは断る（A7）
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Value } from '@sinclair/typebox/value';
import type { AppPaths } from '../paths.ts';
import type { BeatTaskTools } from '../runtimes/types.ts';
import { isBrowserTool } from '../tools/browser/names.ts';
import type { TaskControl, ToolDef } from '../tools/types.ts';

// API のモデルの Build の組から外す道具: 子の担当・ブラウザ・道具の探し（どれも提供元の実行の中の状態に頼る）。network: false なら、効果が network の道具も外す（Codex の Build の A5 で使う）
export function runtimeBuildTools(defs: readonly ToolDef[], options: { network?: boolean } = {}): ToolDef[] {
  return defs.filter(def => def.name !== 'agent_run' && def.name !== 'tool_search' && !isBrowserTool(def.name) && (options.network !== false || def.effect !== 'network'));
}

// 道具の入力の形（TypeBox。そのまま JSON Schema）を、実行役に見せる形にする。TypeBox の印（symbol の鍵）は JSON にすると落ちる
export function toolSchemaOf(def: ToolDef): Record<string, unknown> {
  return JSON.parse(JSON.stringify(def.input)) as Record<string, unknown>;
}

// 実行役の頼みの文に足す、Build の進め方（templates/task.runtime.md）。無ければ空
export function runtimeTaskText(paths: AppPaths): string {
  try { return readFileSync(join(paths.templates, 'task.runtime.md'), 'utf8').replace(/\r\n/gu, '\n').trim(); } catch { return ''; }
}

export const DEFERRED_COMPLETE = 'task_complete';

const RECEIVED = 'beat received task_complete. beat runs the checks (the product check command and the acceptance item commands) after your reply ends, through the same task_complete. If something is not met, the next turn starts with what to fix. End your reply now without calling more tools.';
const ENDED = 'beat refused this call: this Build turn already has its ending (task_complete, task_checkpoint or question_add was received). End your reply now.';

export interface RuntimeTaskRun {
  // 実行役に渡す道具（形つき）。call は 1 つずつ動く
  tools: BeatTaskTools;
  // この回の終え方が決まったか（task_complete を受けた・task_checkpoint・question_add などで control が決まった）
  ended(): boolean;
  // 終え方が決まったときに 1 回呼ぶ（橋が、返事の終わりを短く待ってから実行役を止める）
  onEnded(listener: () => void): void;
  // 返事が終わったあと、受け取っていた task_complete を beat が本物の道具で動かす。受け取っていなければ undefined
  finish(): Promise<{ name: string; input: unknown; text: string; isError: boolean } | undefined>;
  // 動いている・待っている呼び出しが無くなるまで待つ（止めた回の片付けが、まだ動いている呼び出しと競らないように）
  idle(): Promise<void>;
}

export function runtimeTaskRun(input: {
  defs: readonly ToolDef[];
  describe: (def: ToolDef) => string;
  control: { value: TaskControl };
  call: (name: string, args: unknown) => Promise<{ text: string; isError: boolean }>;
}): RuntimeTaskRun {
  const defs = new Map(input.defs.map(def => [def.name, def] as const));
  let deferred: { input: unknown } | undefined;
  let endedOnce = false;
  const listeners: Array<() => void> = [];
  const ended = (): boolean => deferred !== undefined || input.control.value.outcome !== 'none';
  const noteEnded = (): void => {
    if (endedOnce || !ended()) return;
    endedOnce = true;
    for (const listener of listeners.splice(0)) listener();
  };
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(step: () => Promise<T>): Promise<T> => {
    const run = queue.then(step);
    queue = run.then(() => undefined, () => undefined);
    return run;
  };
  const one = async (name: string, args: unknown): Promise<{ text: string; isError: boolean }> => {
    const def = defs.get(name);
    if (!def) return { text: `beat has no Build tool named ${name.slice(0, 80)}`, isError: true };
    if (ended()) return { text: ENDED, isError: true };
    if (name === DEFERRED_COMPLETE) {
      // 形の誤りは、受け取らずにその場で返す（実行役が同じ回で直せる）。中身の確かめ（関門）は返事のあとで beat がする
      if (!Value.Check(def.input, args)) return { text: `beat could not read the task_complete input: ${[...Value.Errors(def.input, args)].slice(0, 3).map(error => `${error.path || '/'} ${error.message}`).join('; ')}`, isError: true };
      deferred = { input: args };
      noteEnded();
      return { text: RECEIVED, isError: false };
    }
    const result = await input.call(name, args);
    noteEnded();
    return result;
  };
  return {
    tools: {
      specs: [...defs.values()].map(def => ({ name: def.name, description: input.describe(def), inputSchema: toolSchemaOf(def) })),
      call: (name, args) => serial(() => one(name, args)),
    },
    ended,
    onEnded: listener => { if (endedOnce) listener(); else listeners.push(listener); },
    idle: () => queue.then(() => undefined),
    finish: () => serial(async () => {
      if (!deferred) return undefined;
      const args = deferred.input;
      const result = await input.call(DEFERRED_COMPLETE, args);
      return { name: DEFERRED_COMPLETE, input: args, ...result };
    }),
  };
}
