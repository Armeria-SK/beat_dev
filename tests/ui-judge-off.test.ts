import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { defaultConfig } from '../src/config/store.ts';
import { en } from '../web/src/i18n/en.ts';
import { decidedByLabel } from '../web/src/runlog-meta.ts';
import { accessWidening } from '../web/src/settings/access.ts';
import type { Config } from '../web/src/settings/model.ts';
import { planSave } from '../web/src/ui/settings/commit.ts';
import { judgeChoice, judgeIsOff, rolesOf, setJudge, setJudgeOn } from '../web/src/ui/settings/view.ts';

// 許可の刷新 第 1 弾 手順 8: Settings の判定役の行は「オン・切の切り替え」と「判定役のモデルの選び」の 2 つ。既定は切（鍵が無い = 切、'on' のときだけオン）。
// 上の帯の「Judge off」、Runs の「off」、道具の行の「No judge」は、今までどおり

const base = (): Config => structuredClone(defaultConfig()) as unknown as Config;
const source = (path: string): string => readFileSync(path, 'utf8');

test('判定役の画面: 鍵が無ければ切（既定）。オンにすると routing.judgeMode が on、切に戻すと鍵が消えて既定に戻る。古い off の書き方も切', () => {
  assert.equal(judgeIsOff(base()), true, '鍵が無ければ切');
  assert.equal(Object.hasOwn(base().routing, 'judgeMode'), false);
  const on = setJudgeOn(base(), true);
  assert.equal(on.routing.judgeMode, 'on');
  assert.equal(judgeIsOff(on), false);
  const off = setJudgeOn(on, false);
  assert.equal(Object.hasOwn(off.routing, 'judgeMode'), false, '切は鍵を消して既定に戻す');
  assert.equal(judgeIsOff(off), true);
  assert.equal(judgeIsOff({ ...base(), routing: { ...base().routing, judgeMode: 'off' } } as Config), true, 'ファイルに off と書いてあっても切');
  assert.equal(judgeIsOff({ ...base(), routing: { ...base().routing, judgeMode: 'maybe' } } as Config), true, 'on 以外はどれも切（サーバーの読み方と同じ）');
});

test('判定役の画面: 判定役のモデルを選んでも、オン・切は変わらない（オンのまま・切のまま）。「会話と同じ」に戻しても同じ', () => {
  const config = { ...base(), routing: { ...base().routing, chat: ['a'], judge: ['b', 'c'] } } as Config;
  const on = setJudgeOn(config, true);
  for (const id of ['a', 'c', '']) {
    const picked = setJudge(on, id);
    assert.equal(picked.routing.judgeMode, 'on', `オンのまま（${id || '会話と同じ'}）`);
    assert.equal(judgeIsOff(picked), false);
  }
  for (const id of ['a', 'c', '']) {
    const picked = setJudge(config, id);
    assert.equal(Object.hasOwn(picked.routing, 'judgeMode'), false, `切のまま（鍵を足さない）（${id || '会話と同じ'}）`);
    assert.equal(judgeIsOff(picked), true);
  }
  assert.equal(judgeChoice(setJudge(on, 'a')), 'a');
  assert.equal(judgeChoice(setJudge(on, '')), '');
  assert.equal(rolesOf(setJudgeOn(setJudge(config, 'a'), false)).judge, 'a', '切にしても選んだモデルは残る');
  assert.deepEqual(setJudge(on, 'c').routing.judge, ['c']);
});

test('判定役の画面: オン・切の切り替えは広がりの確かめを出さない（切は聞く側なので広がらない。オンは持ち主が画面で選ぶ）。保存はそのまま通る', () => {
  const before = base();
  const on = setJudgeOn(before, true);
  assert.deepEqual(accessWidening(before, on), []);
  assert.deepEqual(accessWidening(on, before), []);
  assert.equal(planSave(before, c => setJudgeOn(c, true), null).kind, 'save');
  assert.equal(planSave(on, c => setJudgeOn(c, false), null).kind, 'save');
});

test('判定役の画面: 行の文は、オンは「判定役が決める」、切（既定）は「判定役を呼ばず、全部読み取れるものだけ beat が決め、あとは Pending」。古い「確かめなしで実行」の文は無い', () => {
  assert.match(en['ui.set.models.judgeDesc'], /^On: a judge model decides what is safe to run, instead of asking you/u);
  assert.match(en['ui.set.models.judgeDesc'], /sees your last message and each action/u);
  assert.match(en['ui.set.models.judgeOffDesc'], /^Off \(the default\): no judge model is called/u);
  assert.match(en['ui.set.models.judgeOffDesc'], /Everything else waits for you in Pending/u);
  assert.equal(en['ui.set.models.judgeModel'], 'Judge model');
  assert.ok(!('ui.set.models.judgeOff' in en), '「Off — run without a judge」の選びは無い');
  for (const key of ['access.judgeOff', 'access.judgeOffTaint', 'access.judgeOffForm', 'access.judgeOffSnapshot', 'access.judgeOffStill']) assert.ok(!(key in en), `${key}: 切にする確かめの文は無い`);
  assert.ok(!source('web/src/ui/settings/access-text.tsx').includes("'judge-off'"));
  assert.ok(!/run without a check/u.test(en['ui.judgeOff.title']), '帯の文も、確かめなしで動くとは書かない');
  assert.match(en['ui.judgeOff.title'], /waits for you in Pending/u);
});

test('J-4 画面: Off のあいだ、上の帯（広い画面の横の帯の頭・狭い画面の上の帯）に「Judge off」、押すと Settings の判定役の行がある区分へ。Runs の Judge today の横に off', () => {
  assert.equal(en['ui.judgeOff'], 'Judge off');
  assert.equal(en['ui.runs.judgeOff'], 'off');
  const parts = source('web/src/ui/parts.tsx');
  assert.ok(parts.includes('href="#/settings/models"'));
  assert.ok(source('web/src/ui/Sidebar.tsx').includes('{judgeOff && <JudgeOffChip />}'));
  assert.ok(source('web/src/ui/NarrowBar.tsx').includes('{judgeOff && <JudgeOffChip />}'));
  const app = source('web/src/ui/App.tsx');
  assert.equal(app.split('judgeOff={worker?.judgeOff === true}').length - 1, 2);
  assert.ok(source('web/src/ui/screens/Runs.tsx').includes("{data?.judgeOff && <> <span className=\"bt-chip\" data-judge-off>{t('ui.runs.judgeOff')}</span></>}"));
  assert.ok(source('web/src/ui/screens/Runs.tsx').includes('judgedLine(data.judged) ?? (data.judgeOff ? { allowed: 0, parked: 0, notRun: 0 } : null)'), '判定役の数が 0 の日でも、Off なら Judge today の行と off を出す');
  assert.ok(source('src/web/routes-tasks.ts').includes('judgeOff: judgeOff(app.config())'));
  assert.ok(source('src/web/server.ts').includes('judgeOff: judgeOff(app.config())'));
});

test('J-4 画面: 道具の行と記録に「No judge (owner setting)」', () => {
  assert.equal(decidedByLabel('no-judge'), 'No judge (owner setting)');
  assert.equal(en['ui.tool.noJudge'], 'No judge (owner setting)');
  const row = source('web/src/ui/ToolRow.tsx');
  assert.ok(row.includes("if (gate.by === 'no-judge') return <span className=\"ui-tool__why\">{t('ui.tool.noJudge')}</span>;"));
});
