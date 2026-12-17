import { spawnSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const command = process.argv[2];
const artifact = process.argv[3] === 'artifact';
const allowed = new Set(['types', 'validate', 'inspect', 'check', 'test']);
if (!allowed.has(command) || process.argv.length !== (artifact ? 4 : 3) ||
    (artifact && !['validate', 'inspect', 'check'].includes(command))) {
  console.error('Expected one local plugin command: types, validate, inspect, check, or test.');
  process.exit(1);
}

const root = fileURLToPath(new URL('..', import.meta.url));
if (artifact) {
  try {
    for (const name of ['dist', 'dist/iam']) {
      const status = lstatSync(join(root, name));
      if (status.isSymbolicLink() || !status.isDirectory()) throw new Error();
    }
  } catch {
    console.error('Build the local runtime artifact with npm run build first.');
    process.exit(1);
  }
}

const executable = process.env.ORCA_CLI_COMMAND ||
  (process.env.ORCA_DEV_REPO_ROOT ? 'orca-dev' : process.platform === 'linux' ? 'orca-ide' : 'orca');
const environment = { ...process.env, ORCA_BACKGROUND_LAUNCH: '1', ORCA_DISABLE_BUN_AOT_RUNTIME: '1' };
// Stand-in checks must not inherit a pointer to the person's active app profile.
delete environment.ORCA_USER_DATA_PATH;
const result = spawnSync(executable, ['plugin', command, artifact ? 'dist/iam' : '.', '--json'], {
  cwd: root,
  env: environment,
  stdio: 'inherit',
  shell: false,
});
if (result.error) console.error(`Could not run the selected Orca executable (${result.error.code}).`);
process.exit(result.status ?? 1);
