import assert from 'node:assert/strict';
import { test } from 'node:test';
import { itemCommandNote, itemCommandSeconds } from '../src/projects/gate.ts';
import { acceptanceChange, acceptanceWrite } from '../src/tools/builtin/acceptance.ts';
import { ToolRegistry } from '../src/tools/registry.ts';
import { testConfig } from './helpers.ts';

test('build-wait P5: 受け入れの項目を書く道具の説明に、項目のコマンドが動くシェルと 1 回の秒数（設定から）が入る。設定を変えると変わる', () => {
  const config = testConfig();
  config.tools.shell.shell = 'bash';
  config.tools.shell.timeoutSec = 120;
  for (const tool of [acceptanceWrite, acceptanceChange]) {
    const [spec] = ToolRegistry.specs([tool], config);
    assert.ok(spec!.description.startsWith(tool.description), tool.name);
    assert.match(spec!.description, /beat runs each item command in bash and stops it after 120 s\. Keep item commands short: check the types and run the tests of the change, not every test\.$/u, tool.name);
  }
  config.tools.shell.shell = 'powershell';
  config.tools.shell.timeoutSec = 300;
  config.tools.shell.maxTimeoutSec = 200;
  assert.equal(itemCommandSeconds(config), 200, 'the gate passes no timeoutSec, so the setting is cut at the maximum like any shell_run');
  const [changed] = ToolRegistry.specs([acceptanceWrite], config);
  assert.match(changed!.description, /in Windows PowerShell 5\.1 \(no && or \|\|; write cmd1; if \(\$\?\) \{ cmd2 \}\) and stops it after 200 s\./u);
  assert.equal(itemCommandNote(config), changed!.description.slice(acceptanceWrite.description.length + 1));
  assert.doesNotMatch(changed!.description, /[^\x20-\x7E]/u, 'model-facing text stays ASCII');
});
