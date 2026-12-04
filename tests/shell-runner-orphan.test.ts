import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { resolveShell, runProcess, scrubEnv, which } from '../src/tools/shell/runner.ts';
import { tempDir } from './helpers.ts';

const WINDOWS = process.platform === 'win32';
const bashPath = which('bash');
const bashOk = bashPath !== undefined && spawnSync(bashPath, ['--noprofile', '--norc', '-c', 'echo ok'], { encoding: 'utf8' }).stdout.trim() === 'ok';

const PROBES = [
  { name: 'bash: the leader exits, a background job keeps stdout', script: '(sleep 4; touch late.txt; sleep 8) & echo started' },
  { name: 'bash: the leader stays, a background job keeps stdout', script: '(sleep 4; touch late.txt; sleep 8) & echo started; sleep 30' },
];

for (const probe of PROBES) {
  for (const how of ['timeout', 'abort'] as const) {
    test(`runProcess: a grandchild holding stdout does not keep it open past the ${how} (${probe.name})`, { skip: !bashOk && 'no bash' }, async t => {
      const dir = tempDir(t);
      const spec = resolveShell('bash');
      const stop = new AbortController();
      if (how === 'abort') setTimeout(() => stop.abort(), 1500);
      const started = Date.now();
      const result = await runProcess(spec.file, spec.args(probe.script), {
        cwd: dir, env: scrubEnv(), timeoutMs: how === 'timeout' ? 1500 : 60_000, signal: stop.signal, maxBytes: 10_000, ...(spec.stdin ? { input: spec.stdin(probe.script) } : {}),
      });
      const took = Date.now() - started;
      assert.ok(took < 5000, `took ${took} ms`);
      assert.equal(how === 'timeout' ? result.timedOut : result.aborted, true);
      assert.match(result.stdout, /started/u);
      if (!WINDOWS) {
        await new Promise(r => setTimeout(r, Math.max(0, 5000 - took)));
        assert.equal(existsSync(join(dir, 'late.txt')), false, 'the grandchild survived');
      }
    });
  }
}

// PowerShell は混んだ機械では起動に 1.5 秒より長くかかる。決め打ちの 1.5 秒で切ると 'started' の前に止めてしまうので、abort は 'started' が出てから、timeout は 10 秒にする。
// 孫は出力の口を 60 秒持つ。口が閉じるのを待ってしまう作りなら、上限の 30 秒を大きく超えて返る。孫は自分の PID を書き、試験の片付けで止める（一時フォルダが消える前に読む）
const GRANDCHILD = "require('fs').writeFileSync(process.argv[2], String(process.pid)); setTimeout(() => {}, 60_000);";
const PS_PROBES: Array<{ name: string; script: (grand: string, pidFile: string) => string }> = [
  { name: 'Start-Process -NoNewWindow keeps stdout', script: (grand, pidFile) => `Start-Process -NoNewWindow node -ArgumentList '${grand}','${pidFile}'; 'started'` },
  { name: 'a detached grandchild keeps stdout', script: (grand, pidFile) => `& node -e "require('child_process').spawn(process.execPath,['${grand}','${pidFile}'],{stdio:'inherit',detached:true}).unref()"; 'started'` },
];

for (const probe of PS_PROBES) {
  for (const how of ['timeout', 'abort'] as const) {
    test(`runProcess: a grandchild holding stdout does not keep it open past the ${how} (powershell: ${probe.name})`, { skip: !WINDOWS && 'Windows only', timeout: 120_000 }, async t => {
      const dir = tempDir(t).replaceAll('\\', '/');
      const grand = `${dir}/grand.js`;
      const pidFile = `${dir}/grand.pid`;
      writeFileSync(grand, GRANDCHILD);
      let grandPid = 0;
      t.after(() => { if (grandPid) try { process.kill(grandPid, 'SIGKILL'); } catch { } });
      const spec = resolveShell('powershell');
      const stop = new AbortController();
      let stoppedAt = Date.now();
      const result = await runProcess(spec.file, spec.args(probe.script(grand, pidFile)), {
        cwd: process.cwd(), env: scrubEnv(), timeoutMs: how === 'timeout' ? 10_000 : 110_000, signal: stop.signal, maxBytes: 10_000,
        onSpawn: child => child.stdout?.on('data', (chunk: Buffer) => { if (how === 'abort' && /started/u.test(chunk.toString())) { stoppedAt = Date.now(); stop.abort(); } }),
      });
      const took = Date.now() - stoppedAt;
      for (let i = 0; i < 200 && !existsSync(pidFile); i++) await new Promise(r => setTimeout(r, 100));
      grandPid = Number(readFileSync(pidFile, 'utf8'));
      assert.ok(took < 30_000, `returned ${took} ms after the ${how === 'abort' ? 'abort' : 'start'}`);
      assert.equal(how === 'timeout' ? result.timedOut : result.aborted, true);
      assert.match(result.stdout, /started/u);
    });
  }
}

test('runProcess: tailBytes keeps the real end of output past the cap', async t => {
  const dir = tempDir(t);
  const script = String.raw`process.stdout.write('x'.repeat(5 * 1024 * 1024) + '\nFINAL OUT LINE\n'); process.stderr.write('e'.repeat(300000) + '\nFINAL ERR LINE\n');`;
  const result = await runProcess(process.execPath, ['-e', script], { cwd: dir, env: scrubEnv(), timeoutMs: 30_000, signal: new AbortController().signal, maxBytes: 4096, tailBytes: 2048 });
  assert.equal(result.truncated, true);
  assert.doesNotMatch(result.stdout, /FINAL/u);
  assert.match(result.stdoutTail ?? '', /FINAL OUT LINE\n$/u);
  assert.match(result.stderrTail ?? '', /FINAL ERR LINE\n$/u);
  assert.ok((result.stdoutTail ?? '').length <= 2048);
});

for (const code of [0, 1]) {
  test(`runProcess: settleOnExit returns the real exit code (${code}) soon after the command exits, even if a grandchild keeps stdout`, { timeout: 30_000 }, async () => {
    const script = `require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 8000)'], { stdio: 'inherit', detached: true }).unref(); console.log('leader done'); process.exit(${code});`;
    const started = Date.now();
    const result = await runProcess(process.execPath, ['-e', script], { cwd: process.cwd(), env: scrubEnv(), timeoutMs: 6000, signal: new AbortController().signal, maxBytes: 10_000, settleOnExit: true });
    const took = Date.now() - started;
    assert.ok(took < 4000, `took ${took} ms`);
    assert.equal(result.timedOut, false);
    assert.equal(result.aborted, false);
    assert.equal(result.exitCode, code);
    assert.match(result.stdout, /leader done/u);
  });
}
