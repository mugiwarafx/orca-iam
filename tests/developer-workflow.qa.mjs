import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

test('developer Orca wrapper strips the active profile pointer and permits local stand-ins only', () => {
  const root = mkdtempSync(new URL('./.workflow-fixture-', import.meta.url));
  try {
    mkdirSync(join(root, 'scripts'));
    mkdirSync(join(root, 'dist/iam'), { recursive: true });
    writeFileSync(join(root, 'scripts/orca.mjs'), readFileSync(new URL('../scripts/orca.mjs', import.meta.url)));
    const executable = join(root, 'synthetic-orca');
    const capture = join(root, 'capture');
    writeFileSync(executable, '#!/bin/sh\nset -eu\n' +
      'test "${ORCA_USER_DATA_PATH+x}" != x\n' +
      'test "${ORCA_DISABLE_BUN_AOT_RUNTIME-}" = 1\n' +
      'test "${ORCA_BACKGROUND_LAUNCH-}" = 1\n' +
      'printf \'%s\\n\' "$@" > capture\n');
    chmodSync(executable, 0o755);
    const run = (...args) => spawnSync(process.execPath, ['scripts/orca.mjs', ...args], {
      cwd: root, encoding: 'utf8', env: { ...process.env, ORCA_CLI_COMMAND: executable,
        ORCA_USER_DATA_PATH: 'SYNTHETIC_ACTIVE_PROFILE', ORCA_DISABLE_BUN_AOT_RUNTIME: '0' },
    });
    for (const command of ['types', 'validate', 'inspect', 'check', 'test']) {
      assert.equal(run(command).status, 0, command);
      assert.equal(readFileSync(capture, 'utf8'), `plugin\n${command}\n.\n--json\n`);
    }
    assert.equal(run('validate', 'artifact').status, 0);
    assert.equal(readFileSync(capture, 'utf8'), 'plugin\nvalidate\ndist/iam\n--json\n');
    rmSync(capture);
    for (const args of [['load'], ['install'], ['approve'], ['check', 'extra'], ['test', 'artifact']]) {
      assert.equal(run(...args).status, 1);
      assert.equal(existsSync(capture), false);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
