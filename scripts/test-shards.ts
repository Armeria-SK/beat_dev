// The one way to run the tests, locally and in CI:
//   node scripts/test-shards.ts fast | all | heavy [i/n] [--junit file] [--plan]
//   node scripts/test-shards.ts timings <junit file>...   (rewrite tests/timings.json from junit results)
// heavy = the files in tests/tiers.json (rebuild it with scripts/test-tiers.ts); fast = every other test file.
// heavy i/n picks a slice whose summed time (tests/timings.json, seconds per file) is balanced; a file with no timing counts as the average.
import { spawnSync } from 'node:child_process';
import { globSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = fileURLToPath(new URL('..', import.meta.url));
const json = <T>(name: string): T => JSON.parse(readFileSync(`${root}tests/${name}`, 'utf8'));
const GLOB = 'tests/**/*.test.ts';
const USAGE = 'usage: node scripts/test-shards.ts fast|all|heavy [i/n] [--junit file] [--plan] | timings <junit file>...';
const STARTUP_S = 1;

const { values, positionals: [mode, ...rest] } = parseArgs({ allowPositionals: true, options: { junit: { type: 'string' }, plan: { type: 'boolean', default: false } } });
if (mode !== 'fast' && mode !== 'all' && mode !== 'heavy' && mode !== 'timings') throw new Error(USAGE);
if ((mode === 'timings' ? !rest.length : mode === 'heavy' ? rest.length > 1 : rest.length) || (values.plan && mode !== 'heavy')) throw new Error(USAGE);

const all = globSync(GLOB, { cwd: root }).map(f => f.split(sep).join('/')).sort();
const tiers = new Set(json<string[]>('tiers.json'));
const heavy = all.filter(f => tiers.has(f));
const timings = json<Record<string, number>>('timings.json');

if (mode === 'timings') {
  // junit testcases carry file= and time= (seconds): sum per file, add the node startup, keep the old value of a heavy file the results lack
  const sums: Record<string, number> = {};
  for (const path of rest) {
    for (const [, attrs] of readFileSync(path, 'utf8').matchAll(/<testcase\b([^>]*)>/g)) {
      const a = Object.fromEntries([...attrs!.matchAll(/(\w+)="([^"]*)"/g)].map(m => [m[1], m[2]]));
      if (!a.file) continue;
      const file = relative(root, a.file).split(sep).join('/');
      sums[file] = (sums[file] ?? STARTUP_S) + Number(a.time);
    }
  }
  const next = Object.fromEntries(heavy.map(f => [f, sums[f] === undefined ? timings[f] : Math.round(sums[f] * 10) / 10]).filter(([, s]) => s !== undefined));
  writeFileSync(`${root}tests/timings.json`, `${JSON.stringify(next, null, 2)}\n`);
  console.log(`timings.json: ${Object.keys(next).length} of ${heavy.length} heavy files (${Object.keys(sums).filter(f => tiers.has(f)).length} updated from junit)`);
  process.exit(0);
}

let files: string[] | undefined;
if (mode === 'fast') files = all.filter(f => !tiers.has(f));
else if (mode === 'heavy') {
  const [index, total] = (rest[0] ?? '1/1').split('/').map(Number) as [number, number];
  const known = heavy.filter(f => timings[f] !== undefined);
  const mean = known.reduce((sum, f) => sum + timings[f]!, 0) / (known.length || 1);
  const cost = (f: string) => timings[f] ?? mean;
  // longest file first onto the lightest slice
  const shards = Array.from({ length: total }, () => ({ files: [] as string[], sum: 0 }));
  for (const f of [...heavy].sort((a, b) => cost(b) - cost(a))) {
    const lightest = shards.reduce((a, b) => (b.sum < a.sum ? b : a));
    lightest.files.push(f);
    lightest.sum += cost(f);
  }
  if (values.plan) {
    shards.forEach((s, i) => console.log(`slice ${i + 1}/${total}: ${s.files.length} files, ${s.sum.toFixed(0)} s predicted (mean ${(heavy.reduce((sum, f) => sum + cost(f), 0) / total).toFixed(0)})`));
    process.exit(0);
  }
  if (!shards[index - 1]) throw new Error(`no slice ${rest[0]}`);
  files = shards[index - 1]!.files;
}

const junit = values.junit ? resolve(values.junit) : undefined;
if (junit) mkdirSync(dirname(junit), { recursive: true });
const reporters = ['--test-reporter=spec', '--test-reporter-destination=stdout', ...(junit ? ['--test-reporter=junit', `--test-reporter-destination=${junit}`] : [])];
const run = spawnSync(process.execPath, ['--import', './tests/helpers/tsx-loader.mjs', '--test', '--test-timeout=120000', ...reporters, ...(files ?? [GLOB])], { cwd: root, stdio: 'inherit' });
if (run.error) console.error(`could not start the test process: ${run.error.message}`);
process.exit(run.status ?? 1);
