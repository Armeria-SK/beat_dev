import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

// beat のシェルの中で npm test を動かすと、beat の git の締めの変数（prepareGitRun の GIT_CONFIG_*）が子に入ってくる。
// 試験の読み込み役（tsx-loader.mjs）がそれを外し、試験が動かす git に効かないことを、本物の子のプロセスで確かめる

const LOADER = new URL('./helpers/tsx-loader.mjs', import.meta.url).href;
const PROBE = `
const { execFileSync } = require('node:child_process');
let probe = '';
try { probe = execFileSync('git', ['config', '--get', 'beat.probe'], { encoding: 'utf8' }).trim(); } catch { probe = ''; }
console.log(JSON.stringify({ keys: Object.keys(process.env).filter(k => /^GIT_(CONFIG|ATTR)/i.test(k)).sort(), probe }));
`;

test('試験の読み込み役は、beat が git に付ける GIT_CONFIG_*・GIT_ATTR_NOSYSTEM を外し、試験の中の git に効かせない', () => {
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: 'beat-locked-gitconfig', GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1',
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'beat.probe', GIT_CONFIG_VALUE_0: 'locked',
    GIT_CONFIG_OTHER: 'x',
  };
  const ran = spawnSync(process.execPath, ['--import', LOADER, '-e', PROBE], { encoding: 'utf8', timeout: 60_000, env });
  assert.equal(ran.status, 0, `${ran.stderr}\n${ran.stdout}`);
  const report = JSON.parse(ran.stdout.trim().split('\n').at(-1)!) as { keys: string[]; probe: string };
  assert.deepEqual(report.keys, ['GIT_CONFIG_OTHER'], '外すのは beat の締めの変数だけ');
  assert.equal(report.probe, '', 'GIT_CONFIG_KEY_0 の値は試験の中の git に届かない');
});
