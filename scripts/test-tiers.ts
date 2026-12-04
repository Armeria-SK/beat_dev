// Rebuilds tests/tiers.json from what the tests really do: run `node scripts/test-tiers.ts` (the whole suite, a few minutes).
// A test file is heavy when it starts a process (child_process), opens a listening port, or builds the whole app (new App).
// Run as a preload (--import) it records those events per test file in the file named by TEST_TIERS_LOG.
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire, registerHooks, syncBuiltinESMExports } from 'node:module';
import { relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const root = fileURLToPath(new URL('..', import.meta.url));
const LOG = process.env.TEST_TIERS_LOG;
if (LOG) {
  const require = createRequire(import.meta.url);
  const record = (kind: string) => appendFileSync(LOG, `${relative(root, process.argv[1]!).split(sep).join('/')}\t${kind}\n`);
  const cp = require('node:child_process');
  for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
    const original = cp[name];
    cp[name] = function (this: unknown, ...args: unknown[]) { record(name); return original.apply(this, args); };
    const custom = original[promisify.custom]; // exec and execFile resolve to { stdout, stderr } through this
    if (custom) cp[name][promisify.custom] = (...args: unknown[]) => { record(name); return custom(...args); };
  }
  syncBuiltinESMExports();
  const net = require('node:net');
  const listen = net.Server.prototype.listen;
  net.Server.prototype.listen = function (this: unknown, ...args: unknown[]) { record('listen'); return listen.apply(this, args); };
  (globalThis as { recordApp?: () => void }).recordApp = () => record('app');
  registerHooks({
    load(url, context, nextLoad) {
      const result = nextLoad(url, context);
      if (url.endsWith('/src/app.ts')) result.source = String(result.source).replace('  constructor(options: AppOptions) {', m => `${m} globalThis.recordApp?.();`);
      return result;
    },
  });
}

if (import.meta.main) {
  const log = `${root}tmp/test-tiers.log`;
  mkdirSync(`${root}tmp`, { recursive: true });
  rmSync(log, { force: true });
  const run = spawnSync(process.execPath, ['--import', './tests/helpers/tsx-loader.mjs', '--import', './scripts/test-tiers.ts', '--test', '--test-timeout=120000', '--test-reporter=dot', 'tests/**/*.test.ts'], { cwd: root, stdio: 'inherit', env: { ...process.env, TEST_TIERS_LOG: log } });
  const files = [...new Set(readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => line.split('\t')[0]!))].filter(f => f.endsWith('.test.ts')).sort();
  writeFileSync(`${root}tests/tiers.json`, `${JSON.stringify(files, null, 2)}\n`);
  rmSync(log);
  console.log(`tests/tiers.json: ${files.length} heavy files (test run exit ${run.status})`);
}
