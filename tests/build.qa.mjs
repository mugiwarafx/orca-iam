import assert from 'node:assert/strict';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const files = [
  'orca-plugin.json', 'src/worker.ts', 'src/panel.tsx', 'src/protocol.ts',
  'src/policy-editor-worker.ts', 'src/policy-editor.tsx',
  'src/core/policy.ts', 'src/core/identity.ts', 'src/host/orca-account-cli.ts',
  'src/core/agents.ts', 'src/core/policy-editor.ts',
  'src/host/native-session-metadata.ts', 'src/host/claude-sessions.ts',
  'assets/brand/iam-icona-negre.png', 'assets/brand/iam-icona-blanc.png',
  'assets/providers/claude.png', 'assets/providers/openai-dark.png', 'assets/providers/openai-light.png',
  'assets/iam-cover.png', 'THIRD_PARTY_NOTICES.md',
];
const buildScript = readFileSync(new URL('../scripts/build.mjs', import.meta.url), 'utf8');

function fixture() {
  const root = mkdtempSync(new URL('./.build-canary-', import.meta.url));
  for (const directory of ['scripts', 'src/core', 'src/host', 'tests', 'node_modules', 'assets/brand', 'assets/providers']) mkdirSync(join(root, directory), { recursive: true });
  writeFileSync(join(root, 'scripts/build.mjs'), buildScript);
  writeFileSync(join(root, 'orca-plugin.json'), JSON.stringify({
    main: 'src/worker.ts', icon: 'assets/brand/iam-icona-negre.png', cover: { path: 'assets/iam-cover.png', alt: 'Synthetic IAM' },
    contributes: { panels: [{ entry: 'src/panel.tsx' }] },
  }));
  for (const name of files.slice(1)) {
    writeFileSync(join(root, name), name.endsWith('.png')
      ? readFileSync(new URL('../' + name, import.meta.url)) : `// Synthetic ${name}\n`);
  }
  writeFileSync(join(root, 'tests/ignored.test.ts'), 'SYNTHETIC_BUILD_PRIVATE_CANARY');
  writeFileSync(join(root, 'node_modules/ignored.js'), 'SYNTHETIC_BUILD_PRIVATE_CANARY');
  return root;
}

function build(root) {
  return spawnSync(process.execPath, ['scripts/build.mjs'], { cwd: root, encoding: 'utf8' });
}

function contents(directory, prefix = '') {
  return readdirSync(directory).flatMap((entry) => {
    const path = join(directory, entry);
    return lstatSync(path).isDirectory() ? contents(path, `${prefix}${entry}/`) : [`${prefix}${entry}`];
  });
}

test('runtime packaging is repeatable and copies only the reviewed regular runtime files', () => {
  const root = fixture();
  try {
    for (let repetition = 0; repetition < 2; repetition += 1) {
      assert.equal(build(root).status, 0);
      assert.deepEqual(contents(join(root, 'dist/iam')).sort(), [...files].sort());
      for (const file of files) assert.deepEqual(readFileSync(join(root, 'dist/iam', file)), readFileSync(join(root, file)));
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('runtime packaging refuses symlink sources and output ancestors without touching their targets', () => {
  for (const link of ['src/worker.ts', 'assets/brand/iam-icona-negre.png', 'assets/providers', 'dist', 'dist/iam']) {
    const root = fixture();
    try {
      const guard = join(root, 'guard-target');
      mkdirSync(guard);
      writeFileSync(join(guard, 'canary'), 'SYNTHETIC_BUILD_GUARD');
      const target = join(root, link);
      if (link.startsWith('src/') || link.startsWith('assets/')) {
        const directory = lstatSync(target).isDirectory();
        rmSync(target, { recursive: directory });
        symlinkSync(directory ? guard : join(guard, 'canary'), target, directory ? 'dir' : 'file');
      } else {
        if (link === 'dist/iam') mkdirSync(join(root, 'dist'));
        symlinkSync(guard, target, 'dir');
      }
      const result = build(root);
      assert.equal(result.status, 1);
      assert.equal(readFileSync(join(guard, 'canary'), 'utf8'), 'SYNTHETIC_BUILD_GUARD');
      assert.deepEqual(readdirSync(guard), ['canary']);
      if (link.startsWith('src/') || link.startsWith('assets/')) assert.equal(existsSync(join(root, 'dist')), false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});
