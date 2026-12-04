// The one way to run the tests, locally and in CI:
//   node scripts/test-shards.ts fast|all|heavy [i/n] [--junit file] [--plan]
// heavy = the files in tests/tiers.json (real processes, whole app, ports, git, browser); fast = every other test file.
// heavy i/n picks a slice whose summed time (tests/timings.json, seconds per file) is balanced; a file with no timing counts as the average.
import { spawnSync } from 'node:child_process';
import { globSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = fileURLToPath(new URL('..', import.meta.url));
const json = <T>(name: string): T => JSON.parse(readFileSync(`${root}tests/${name}`, 'utf8'));
const GLOB = 'tests/**/*.test.ts';
const TIMEOUT_MS = 120000;

/** Longest file first onto the lightest shard. Deterministic for a given file list and timings. */
export function shardsOf(heavy: string[], timings: Record<string, number>, total: number): string[][] {
  const known = heavy.filter(f => timings[f] !== undefined);
  const mean = known.length ? known.reduce((sum, f) => sum + timings[f]!, 0) / known.length : 1;
  const cost = (f: string) => timings[f] ?? mean;
  const shards = Array.from({ length: total }, () => ({ files: [] as string[], sum: 0 }));
  for (const f of [...heavy].sort((a, b) => cost(b) - cost(a) || a.localeCompare(b))) {
    const lightest = shards.reduce((a, b) => (b.sum < a.sum ? b : a));
    lightest.files.push(f);
    lightest.sum += cost(f);
  }
  return shards.map(s => s.files.sort());
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { junit: { type: 'string' }, plan: { type: 'boolean', default: false } } });
  const [tier, slice] = positionals;
  if (tier !== 'fast' && tier !== 'all' && tier !== 'heavy') throw new Error('usage: node scripts/test-shards.ts fast|all|heavy [i/n] [--junit file] [--plan]');
  const all = globSync(GLOB, { cwd: root }).map(f => f.replaceAll(sep, '/')).sort();
  const tiers = new Set(json<string[]>('tiers.json'));
  const heavy = all.filter(f => tiers.has(f));
  let files: string[] | undefined;
  if (tier === 'fast') files = all.filter(f => !tiers.has(f));
  else if (tier === 'heavy') {
    const [index, total] = (slice ?? '1/1').split('/').map(Number) as [number, number];
    const timings = json<Record<string, number>>('timings.json');
    const shards = shardsOf(heavy, timings, total);
    if (values.plan) {
      const mean = heavy.reduce((sum, f) => sum + (timings[f] ?? 0), 0) / total;
      shards.forEach((s, i) => console.log(`shard ${i + 1}/${total}: ${s.length} files, ${s.reduce((sum, f) => sum + (timings[f] ?? 0), 0).toFixed(0)} s predicted (mean ${mean.toFixed(0)})`));
      process.exit(0);
    }
    files = shards[index - 1];
    if (!files) throw new Error(`no shard ${slice}`);
  }
  if (values.junit) mkdirSync(dirname(values.junit), { recursive: true });
  const reporters = ['--test-reporter=spec', '--test-reporter-destination=stdout', ...(values.junit ? ['--test-reporter=junit', `--test-reporter-destination=${values.junit}`] : [])];
  const run = spawnSync(process.execPath, ['--import', './tests/helpers/tsx-loader.mjs', '--test', `--test-timeout=${TIMEOUT_MS}`, '--test-force-exit', ...reporters, ...(files ?? [GLOB])], { cwd: root, stdio: 'inherit' });
  process.exit(run.status ?? 1);
}
