import type { ModelView, ProviderKeyState } from '../../api.ts';
import { RUNTIME_BACKGROUND_HEAD_OPEN } from '../../../../src/shared/runtime-build.ts';
import { isRuntimeEntry, type Config } from '../../settings/model.ts';

export type Reach = 'ok' | 'warn' | 'danger';

const REACH_OF: Record<string, Reach> = {
  ok: 'ok', too_small: 'ok', exceeds_model: 'ok', unknown: 'ok',
  unreachable: 'warn',
  no_api_key: 'danger', not_found: 'danger', error: 'danger',
};

export type ModelReach = Reach | 'small';

export function modelReach(status: string): ModelReach {
  return status === 'too_small' ? 'small' : REACH_OF[status] ?? 'danger';
}

export function providerReach(providerId: string, models: readonly ModelView[]): Reach | null {
  const seen = models.filter(m => m.provider === providerId && m.probe).map(m => REACH_OF[m.probe!.status] ?? 'danger');
  if (seen.length === 0) return null;
  if (seen.includes('ok')) return 'ok';
  return seen.includes('danger') ? 'danger' : 'warn';
}

export function lastChecked(providerId: string, models: readonly ModelView[]): number | null {
  const times = models.filter(m => m.provider === providerId && m.probe).map(m => m.probe!.checkedAt);
  return times.length ? Math.max(...times) : null;
}

export type KeyLine = 'set' | 'os' | 'none' | 'loading' | 'failed' | 'unsafe';

export function keyLine(state: ProviderKeyState | 'failed' | null, unsafe: boolean): KeyLine {
  if (unsafe) return 'unsafe';
  if (state === null) return 'loading';
  if (state === 'failed') return 'failed';
  if (!state.set) return 'none';
  return state.source === 'os' ? 'os' : 'set';
}

export interface Roles { conversation: string | null; judge: string; fallback: string[]; background: string[] }

export function rolesOf(config: Config): Roles {
  const chat = Array.isArray(config.routing?.chat) ? config.routing.chat as string[] : [];
  const background = Array.isArray(config.routing?.background) ? config.routing.background as string[] : [];
  const judge = Array.isArray(config.routing?.judge) ? config.routing.judge as string[] : [];
  return { conversation: chat[0] ?? null, judge: judge[0] ?? '', fallback: chat.slice(1), background: [...background] };
}

export const judgeBackups = (config: Config): string[] => (Array.isArray(config.routing?.judge) ? (config.routing.judge as string[]).slice(1) : []);

// 判定役は routing.judgeMode が 'on' のときだけ動く。書かれていない（既定）・'off' は切（サーバーの judgeOff と同じ読み方）。
export const judgeIsOff = (config: Config): boolean => config.routing?.judgeMode !== 'on';

export const judgeChoice = (config: Config): string => rolesOf(config).judge;

// オン・切だけを変える。判定役のモデルの選びは触らない。切は鍵を消して既定に戻す
export function setJudgeOn(config: Config, on: boolean): Config {
  const routing = { ...config.routing };
  if (on) routing.judgeMode = 'on'; else delete routing.judgeMode;
  return { ...config, routing };
}

// 判定役のモデルだけを選ぶ。オン・切（judgeMode）は触らない
export function setJudge(config: Config, id: string): Config {
  const routing = { ...config.routing };
  const tail = Array.isArray(routing.judge) ? (routing.judge as string[]).slice(1).filter(x => x !== id) : [];
  if (id) routing.judge = [id, ...tail]; else delete routing.judge;
  return { ...config, routing };
}

export const scoutBackups = (config: Config): string[] => (Array.isArray(config.routing?.scout) ? (config.routing.scout as string[]).slice(1) : []);

export const scoutChoice = (config: Config): string => (Array.isArray(config.routing?.scout) ? (config.routing.scout as string[])[0] ?? '' : '');

export function setScout(config: Config, id: string): Config {
  const routing = { ...config.routing };
  const tail = Array.isArray(routing.scout) ? (routing.scout as string[]).slice(1).filter(x => x !== id) : [];
  if (id) routing.scout = [id, ...tail]; else delete routing.scout;
  return { ...config, routing };
}

export const scoutEffort = (config: Config): string => (typeof config.scout?.effort === 'string' ? config.scout.effort as string : '');

export function setScoutEffort(config: Config, effort: string): Config {
  const scout = { ...config.scout };
  if (effort) scout.effort = effort; else delete scout.effort;
  const next = { ...config, scout };
  if (Object.keys(scout).length === 0) delete next.scout;
  return next;
}

// 会話のモデルを決める。実行役のモデルは会話の先頭にだけ置けるので、先頭から外れた実行役のモデルは、控えにも残さない
// 会話の並びが空（自動 = 提供元のモデル全部）のときは、その並びを写してから先頭に置く（予備の提供元のモデルを黙って外さない）
export function setConversation(config: Config, id: string): Config {
  const models = (config.models ?? []) as Array<{ id: string; runtime?: unknown }>;
  const runtimeIds = new Set(models.filter(isRuntimeEntry).map(m => m.id));
  const stored = config.routing.chat as string[];
  const base = stored.length === 0 ? models.filter(m => !runtimeIds.has(m.id)).map(m => m.id) : stored;
  const chat = base.filter(x => x !== id && !runtimeIds.has(x));
  return { ...config, routing: { ...config.routing, chat: [id, ...chat] } };
}

// Background の先頭に置いた実行役のモデル（無ければ ''）。実行役のモデルを Background に置けるのは先頭だけで、RUNTIME_BACKGROUND_HEAD_OPEN のときだけ（AR-11b-2）
export function backgroundHead(config: Config): string {
  const models = (config.models ?? []) as Array<{ id: string; runtime?: unknown }>;
  const first = rolesOf(config).background[0];
  return first !== undefined && models.some(m => m.id === first && isRuntimeEntry(m)) ? first : '';
}

// Background の先頭に置ける実行役のモデル。閉じているあいだは無し
export function backgroundHeadChoices(config: Config, open: boolean = RUNTIME_BACKGROUND_HEAD_OPEN): string[] {
  return open ? ((config.models ?? []) as Array<{ id: string; runtime?: unknown }>).filter(isRuntimeEntry).map(m => m.id) : [];
}

// Background の先頭の実行役の種類（claude-code・codex）。先頭が実行役でなければ null
export function backgroundHeadKind(config: Config): string | null {
  const head = backgroundHead(config);
  if (head === '') return null;
  const runtime = ((config.models ?? []) as Array<{ id: string; runtime?: unknown }>).find(m => m.id === head)?.runtime;
  return ((config.runtimes ?? []) as Array<{ id: string; kind?: unknown }>).find(r => r.id === runtime)?.kind as string | undefined ?? null;
}

// Background の先頭の実行役を選ぶ（'' で外す）。後ろには提供元のモデルだけを残す。並びが空（自動 = 提供元のモデル全部）なら、その並びを写してから先頭に置く（振り返りが使う提供元のモデルを黙って外さない）
export function setBackgroundHead(config: Config, id: string): Config {
  const models = (config.models ?? []) as Array<{ id: string; runtime?: unknown }>;
  const runtimeIds = new Set(models.filter(isRuntimeEntry).map(m => m.id));
  const stored = rolesOf(config).background;
  const tail = (stored.length === 0 && id !== '' ? models.map(m => m.id) : stored).filter(x => !runtimeIds.has(x));
  return { ...config, routing: { ...config.routing, background: id === '' ? tail : [id, ...tail] } };
}

// Background の提供元のモデルの並びを変える。先頭の実行役のモデルはそのまま
export function setBackgroundOrder(config: Config, ids: readonly string[]): Config {
  const head = backgroundHead(config);
  return { ...config, routing: { ...config.routing, background: head === '' ? [...ids] : [head, ...ids.filter(x => x !== head)] } };
}

export function setFallback(config: Config, ids: readonly string[]): Config {
  const head = (config.routing.chat as string[])[0];
  const rest = ids.filter(x => x !== head);
  return { ...config, routing: { ...config.routing, chat: head === undefined ? rest : [head, ...rest] } };
}

export function moveItem<T>(list: readonly T[], index: number, delta: -1 | 1): T[] {
  const to = index + delta;
  if (index < 0 || index >= list.length || to < 0 || to >= list.length) return [...list];
  const next = [...list];
  [next[index], next[to]] = [next[to]!, next[index]!];
  return next;
}
