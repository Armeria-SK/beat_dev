import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startApp } from './app-setup.ts';

// 許可の刷新 第 1 弾 安全の審査（2 回目）の項目 6・7: 起動のときの知らせ

type Raw = Record<string, any>;

test('項目 6: 古い設定の deny・ask が新しい形に移せなかったとき、起動のログ（WARN）と持ち主への知らせ（health_alert）に出る。移せたものだけなら出さない', async t => {
  const lost = await startApp(t, { configure: c => { const tools = c.tools as unknown as Raw; tools.shell.deny = ['"quoted"', 'git push']; tools.shell.ask = ['$X']; } });
  lost.app.config();
  const notes = lost.app.notifications.list().filter(n => n.dedup_key === `permissions-lost:${lost.app.bus.bootId}`);
  assert.equal(notes.length, 1, JSON.stringify(lost.app.notifications.list()));
  assert.equal(notes[0]!.kind, 'health_alert');
  assert.equal(notes[0]!.link, '#/settings');
  assert.match(notes[0]!.body ?? '', /"quoted"/u);
  assert.match(notes[0]!.body ?? '', /\$X/u);
  assert.equal(/git push/u.test(notes[0]!.body ?? ''), false, '移せた行は出さない');
  assert.equal(lost.logs.filter(line => line.startsWith('[WARN]') && line.includes('not carried over')).length, 1, lost.logs.join('\n'));
  lost.app.config();
  assert.equal(lost.app.notifications.list().filter(n => n.dedup_key?.startsWith('permissions-lost')).length, 1, '同じ内容は読み直しても重ねない');

  const clean = await startApp(t, { configure: c => { const tools = c.tools as unknown as Raw; tools.shell.deny = ['git push']; tools.shell.allow = ['git "x"']; } });
  clean.app.config();
  assert.equal(clean.app.notifications.list().some(n => n.dedup_key?.startsWith('permissions-lost')), false);
});
