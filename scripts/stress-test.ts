// 揺れる試験を手元で再現する道具（test-reliability フェーズ 1）。CPU を空回り（--load 本）で埋めながら、1 つの試験ファイルを --runs 回（同時に --parallel 本）流す。
// node scripts/stress-test.ts [--runs 30] [--parallel 4] [--load 20] [--name <絞り込み>] <試験ファイル>
// 回ごとに合否・時間・終わりのコードを 1 行、落ちた回は出力の終わりを出す。1 回でも落ちたら終わりのコードは 1
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Worker } from 'node:worker_threads';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { runs: { type: 'string', default: '30' }, parallel: { type: 'string', default: '4' }, load: { type: 'string', default: '0' }, name: { type: 'string' } },
});
if (positionals.length !== 1) {
  console.error('usage: node scripts/stress-test.ts [--runs 30] [--parallel 4] [--load 20] [--name <pattern>] <test file>');
  process.exit(2);
}
const runs = Number(values.runs);
const burners = Array.from({ length: Number(values.load) }, () => new Worker('for (;;) {}', { eval: true }));

function runOnce(n: number): Promise<boolean> {
  const started = Date.now();
  const args = ['--import', './tests/helpers/tsx-loader.mjs', '--test', '--test-timeout=120000', '--test-reporter=spec', ...(values.name ? ['--test-name-pattern', values.name] : []), positionals[0]!];
  const child = spawn(process.execPath, args, { cwd: fileURLToPath(new URL('..', import.meta.url)), stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString('utf8'); });
  child.stderr.on('data', (chunk: Buffer) => { output += chunk.toString('utf8'); });
  return new Promise(resolve => child.on('close', (code, signal) => {
    console.log(`run ${n}: ${code === 0 ? 'pass' : 'FAIL'} ${((Date.now() - started) / 1000).toFixed(1)} s, exit ${code ?? signal}`);
    if (code !== 0) console.log(output.split('\n').slice(-60).map(line => `  | ${line}`).join('\n'));
    resolve(code === 0);
  }));
}

let next = 0;
let failed = 0;
await Promise.all(Array.from({ length: Math.min(Number(values.parallel), runs) }, async () => {
  while (next < runs) if (!await runOnce(++next)) failed += 1;
}));
await Promise.all(burners.map(burner => burner.terminate()));
console.log(`${failed} of ${runs} runs failed (${positionals[0]}${values.name ? ` --name ${values.name}` : ''}, load ${values.load}, parallel ${values.parallel})`);
process.exitCode = failed > 0 ? 1 : 0;
