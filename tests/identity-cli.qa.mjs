import assert from 'node:assert/strict';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
  rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { buildCliEnvironment, runAccountList, runAccountRoster } from '../src/host/orca-account-cli.ts';
import { IDENTITY_JSON_MAX_BYTES } from '../src/core/identity.ts';

const marker = 'IAM_V2_SYNTHETIC_PRIVATE_CANARY_72af';
const forbidden = [
  'ORCA_ENVIRONMENT', 'ORCA_PAIRING_CODE', 'ORCA_CLI_COMMAND', 'ORCA_DEV_REPO_ROOT',
  'ORCA_PROFILE', 'ORCA_USER_DATA_DIR', 'ORCA_TERMINAL_HANDLE', 'ORCA_SESSION_ID',
  'NODE_OPTIONS', 'NODE_PATH', 'BUN_OPTIONS', 'ELECTRON_RUN_AS_NODE',
  'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY',
  'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES',
];
const allowed = [
  'PATH', 'LANG', 'LC_ALL', 'GIT_TERMINAL_PROMPT', 'ORCA_USER_DATA_PATH',
  'ORCA_BACKGROUND_LAUNCH', 'ORCA_DISABLE_BUN_AOT_RUNTIME', 'HOME',
];
const quote = (value) => "'" + value.replace(/'/g, "'\\''") + "'";

function envelope(provider = 'claude', resultOverrides = {}) {
  const row = {
    id: 'managed-fixture-a', email: 'Engineer@Example.ORG',
    createdAt: 1, updatedAt: 2, lastAuthenticatedAt: 3,
    ...(provider === 'claude' ? {
      authMethod: 'subscription-oauth', managedAuthRuntime: 'host',
      home: `/synthetic-private/${marker}`, organizationName: marker,
    } : {
      managedHomeRuntime: 'host', providerAccountId: 'provider-id-fixture',
      workspaceAccountId: 'workspace-id-fixture', workspaceLabel: marker,
    }),
  };
  return {
    id: 'fixture-request', ok: true,
    result: { accounts: [row], activeAccountId: row.id, ...resultOverrides },
    _meta: { runtimeId: 'fixture-runtime' },
  };
}

function fixture(program) {
  const root = mkdtempSync(new URL('./.identity-cli-', import.meta.url));
  const profile = join(root, 'empty synthetic profile');
  const cwd = join(root, 'synthetic resources');
  const capture = join(root, 'capture.json');
  const argv = join(root, 'argv.txt');
  const executable = join(root, 'orca fixture ; inert');
  mkdirSync(profile);
  mkdirSync(cwd);
  writeFileSync(executable, '#!/bin/sh\nset -eu\n' +
    `capturePath=${quote(capture)}\n` +
    `printf '%s\\n' "$@" > ${quote(argv)}\n` +
    'unsafe=0\n' + forbidden.map((key) =>
      `if [ "\${${key}+x}" = x ]; then unsafe=$((unsafe+1)); fi\n`).join('') +
    'fixedPath=false; nativeLauncher=false; profileMatches=false; homeMatches=false\n' +
    "if [ \"${PATH-}\" = '/usr/bin:/bin:/usr/sbin:/sbin' ]; then fixedPath=true; fi\n" +
    "if [ \"${ORCA_DISABLE_BUN_AOT_RUNTIME-}\" = '1' ]; then nativeLauncher=true; fi\n" +
    `if [ "\${ORCA_USER_DATA_PATH-}" = ${quote(profile)} ]; then profileMatches=true; fi\n` +
    `if [ "\${HOME-}" = ${quote(root)} ]; then homeMatches=true; fi\n` +
    'printf \'{"pid":%s,"unsafeEnvironmentKeys":%s,"fixedPath":%s,"nativeLauncher":%s,"profileMatches":%s,"homeMatches":%s}\\n\' ' +
    '"$$" "$unsafe" "$fixedPath" "$nativeLauncher" "$profileMatches" "$homeMatches" > "$capturePath"\n' + program + '\n');
  chmodSync(executable, 0o755);
  return {
    root, profile, cwd, capture, argv, executable,
    env: {
      ORCA_USER_DATA_PATH: profile, HOME: root,
      PATH: marker, ORCA_DISABLE_BUN_AOT_RUNTIME: '0',
      ...Object.fromEntries(forbidden.map((key) => [key, marker])),
    },
  };
}

function launch(input, overrides = {}) {
  return { executable: input.executable, cwd: input.cwd, env: input.env, ...overrides };
}

function assertPrivate(result) {
  assert(!JSON.stringify(result).includes(marker), 'raw private fields never survive the adapter');
  assert(Object.keys(result).every((key) => ['state', 'selection', 'reason'].includes(key)));
  if (result.state === 'ok') {
    assert.deepEqual(Object.keys(result.selection).sort(), ['accountId', 'email', 'kind', 'provider', 'reason']);
    if (result.selection.kind === 'unknown') {
      assert.equal(result.selection.accountId, null);
      assert.equal(result.selection.email, null);
    }
  }
}

const quietProgram = (text) => `printf '%s' ${quote(marker)} >&2\nprintf '%s' ${quote(text)}`;
const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
function alive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }
async function assertGone(pid) {
  for (let attempt = 0; attempt < 40 && alive(pid); attempt += 1) await wait(20);
  assert.equal(alive(pid), false, 'synthetic subprocess must be gone');
}

test('environment construction keeps only explicit host routing and fixed safety values', () => {
  const source = {
    ORCA_USER_DATA_PATH: '/synthetic/profile', HOME: '/synthetic/home',
    PATH: marker, ORCA_DISABLE_BUN_AOT_RUNTIME: '0',
    ...Object.fromEntries(forbidden.map((key) => [key, marker])),
  };
  const result = buildCliEnvironment(source);
  assert(result);
  assert(Object.isFrozen(result));
  assert.deepEqual(Object.keys(result).sort(), [...allowed].sort());
  assert.equal(result.PATH, '/usr/bin:/bin:/usr/sbin:/sbin');
  assert.equal(result.ORCA_DISABLE_BUN_AOT_RUNTIME, '1');
  assert.equal(result.GIT_TERMINAL_PROMPT, '0');
  assert(!JSON.stringify(result).includes(marker));
  for (const profile of [undefined, '', 'relative-profile', '/synthetic/../profile', '/synthetic/profile\n']) {
    assert.equal(buildCliEnvironment({ ...source, ORCA_USER_DATA_PATH: profile }), null);
  }
  assert(!Object.hasOwn(buildCliEnvironment({ ORCA_USER_DATA_PATH: '/synthetic/profile', HOME: 'relative-home' }), 'HOME'));
});

test('real subprocess path uses exact provider arguments, handles spaces without a shell and strips unsafe env', async () => {
  for (const provider of ['claude', 'codex']) {
    const input = fixture(quietProgram(JSON.stringify(envelope(provider))));
    try {
      const result = await runAccountList(provider, launch(input));
      assert.equal(result.state, 'ok', JSON.stringify(result));
      assert.equal(result.selection.provider, provider);
      assert.equal(result.selection.kind, 'managed');
      assert.equal(result.selection.accountId, 'managed-fixture-a');
      assert.equal(result.selection.email, 'engineer@example.org');
      assertPrivate(result);
      const observed = JSON.parse(readFileSync(input.capture, 'utf8'));
      assert.deepEqual(readFileSync(input.argv, 'utf8').trim().split('\n'), ['account', 'list', '--agent', provider, '--json']);
      assert.equal(observed.unsafeEnvironmentKeys, 0);
      assert.equal(observed.fixedPath, true);
      assert.equal(observed.nativeLauncher, true);
      assert.equal(observed.profileMatches, true);
      assert.equal(observed.homeMatches, true);
      await assertGone(observed.pid);
    } finally { rmSync(input.root, { recursive: true, force: true }); }
  }
});

test('a profile mismatch only yields a pair to an explicit private roster request', async () => {
  const response = envelope();
  const row = response.result.accounts[0];
  row.needsSignIn = true;
  row.mismatchedLogin = { email: 'Alt@Example.org', organizationUuid: null, organizationName: marker };
  const input = fixture(quietProgram(JSON.stringify(response)));
  try {
    const automatic = await runAccountRoster('claude', launch(input));
    assert.equal(automatic.state, 'ok');
    assert.equal(automatic.conflicts, undefined);
    assert.doesNotMatch(JSON.stringify(automatic), /@example\.org/i);
    const requested = await runAccountRoster('claude', launch(input), undefined, true);
    assert.deepEqual(requested.roster, automatic.roster);
    assert.deepEqual([...requested.conflicts], [[row.id, {
      savedEmail: 'engineer@example.org', loginEmail: 'alt@example.org'
    }]]);
    assert.deepEqual(readFileSync(input.argv, 'utf8').trim().split('\n'), ['account', 'list', '--agent', 'claude', '--json']);
    const selected = await runAccountList('claude', launch(input));
    assert.equal(selected.selection.reason, 'sign-in-required');
    assertPrivate(selected);
  } finally { rmSync(input.root, { recursive: true, force: true }); }
});

test('official system sign-in status does not invalidate a different usable managed selection', async () => {
  const input = fixture(quietProgram(JSON.stringify(envelope('claude', { systemDefaultNeedsSignIn: 'expired' }))));
  try {
    const result = await runAccountList('claude', launch(input));
    assert.equal(result.state, 'ok');
    assert.equal(result.selection.kind, 'managed');
    assertPrivate(result);
  } finally { rmSync(input.root, { recursive: true, force: true }); }
});

test('misleading providers, untrusted paths and unsafe profile settings cannot start the fixture', async () => {
  const input = fixture(quietProgram(JSON.stringify(envelope())));
  try {
    for (const provider of ['claude-agent-teams', 'CLAUDE', 'claude --json', '__proto__']) {
      assert.deepEqual(await runAccountList(provider, launch(input)), { state: 'unsupported', reason: 'unsupported-host' });
    }
    for (const overrides of [
      { executable: 'relative-cli' }, { cwd: 'relative-directory' },
      { env: { HOME: input.root } },
      { env: { ORCA_USER_DATA_PATH: join(input.root, 'missing-profile') } },
      { timeoutMs: 3001 }, { maxBytes: IDENTITY_JSON_MAX_BYTES + 1 },
    ]) {
      assert.deepEqual(await runAccountList('claude', launch(input, overrides)), { state: 'unsupported', reason: 'unsupported-host' });
    }
    for (const [name, target, directory] of [
      ['linked-cli', input.executable, false], ['linked-cwd', input.cwd, true], ['linked-profile', input.profile, true],
    ]) {
      const link = join(input.root, name);
      symlinkSync(target, link, directory ? 'dir' : 'file');
      const overrides = name === 'linked-cli' ? { executable: link }
        : name === 'linked-cwd' ? { cwd: link } : { env: { ...input.env, ORCA_USER_DATA_PATH: link } };
      assert.deepEqual(await runAccountList('claude', launch(input, overrides)), { state: 'unsupported', reason: 'unsupported-host' });
    }
    assert.equal(existsSync(input.capture), false);
  } finally { rmSync(input.root, { recursive: true, force: true }); }
});

test('malformed, repeated or credential-like output is projected to a safe unknown without raw details', async () => {
  const selected = JSON.stringify(envelope());
  const privateExtras = envelope();
  privateExtras.result.accounts[0].oauthToken = marker;
  const repeats = selected.replace('"activeAccountId":"managed-fixture-a"', '"activeAccountId":"other","activeAccountId":"managed-fixture-a"');
  for (const text of [
    `${marker}\n${selected}`, selected + marker, repeats,
    selected.replace('"ok":true', '"ok":false'), JSON.stringify(privateExtras),
    JSON.stringify({ ...envelope(), provider: 'codex', token: marker }),
  ]) {
    const input = fixture(quietProgram(text));
    try {
      const result = await runAccountList('claude', launch(input));
      assert.equal(result.state, 'ok');
      assert.equal(result.selection.kind, 'unknown');
      assertPrivate(result);
    } finally { rmSync(input.root, { recursive: true, force: true }); }
  }
});

test('nonzero exits and invalid UTF-8 return static unavailable results', async () => {
  for (const program of [
    `printf '%s' ${quote(marker)} >&2\nexit 7`,
    String.raw`printf '\377'`,
  ]) {
    const input = fixture(program);
    try {
      const result = await runAccountList('claude', launch(input));
      assert.deepEqual(result, { state: 'unavailable', reason: 'unavailable' });
      assertPrivate(result);
    } finally { rmSync(input.root, { recursive: true, force: true }); }
  }
});

test('output byte limits and deadlines terminate the controlled query', async () => {
  for (const [program, overrides, reason] of [
    ["/usr/bin/awk 'BEGIN { for (i=0; i<32769; i++) printf \"é\" }'\n/bin/sleep 5", {}, 'output-limit'],
    ['/bin/sleep 5', { timeoutMs: 300 }, 'timeout'],
  ]) {
    const input = fixture(program);
    try {
      const result = await runAccountList('claude', launch(input, overrides));
      assert.deepEqual(result, { state: 'unavailable', reason });
      assertPrivate(result);
      if (existsSync(input.capture)) await assertGone(JSON.parse(readFileSync(input.capture, 'utf8')).pid);
    } finally { rmSync(input.root, { recursive: true, force: true }); }
  }
});

test('cancellation is supported before and during a controlled query', async () => {
  const input = fixture('/bin/sleep 5');
  try {
    const early = new AbortController();
    early.abort();
    assert.deepEqual(await runAccountList('claude', launch(input), early.signal), { state: 'unavailable', reason: 'cancelled' });
    assert.equal(existsSync(input.capture), false);
    const running = new AbortController();
    const result = runAccountList('claude', launch(input), running.signal);
    const timer = setTimeout(() => running.abort(), 300);
    try {
      assert.deepEqual(await result, { state: 'unavailable', reason: 'cancelled' });
      if (existsSync(input.capture)) await assertGone(JSON.parse(readFileSync(input.capture, 'utf8')).pid);
    } finally { clearTimeout(timer); }
  } finally { rmSync(input.root, { recursive: true, force: true }); }
});

test('success, failure and timeout leave no controlled descendant processes', async () => {
  for (const exit of ['success', 'failure', 'timeout']) {
    const program = "(trap '' TERM; /bin/sleep 5) >/dev/null 2>&1 &\n" +
      'descendant=$!\nprintf \'{"pid":%s,"descendant":%s}\\n\' "$$" "$descendant" > "$capturePath"\n' +
      (exit === 'success' ? quietProgram(JSON.stringify(envelope())) + '\nexit 0'
        : exit === 'failure' ? 'exit 7' : "trap '' TERM\n/bin/sleep 5");
    const input = fixture(program);
    try {
      const result = await runAccountList('claude', launch(input, { timeoutMs: exit === 'timeout' ? 2500 : 3000 }));
      assert.equal(result.state, exit === 'success' ? 'ok' : 'unavailable', JSON.stringify(result));
      if (result.state === 'unavailable') assert.equal(result.reason, exit === 'timeout' ? 'timeout' : 'unavailable');
      assertPrivate(result);
      // A deadline may expire before the synthetic program's first instruction.
      if (exit === 'timeout' && !existsSync(input.capture)) continue;
      const observed = JSON.parse(readFileSync(input.capture, 'utf8'));
      assert.equal(typeof observed.descendant, 'number');
      await assertGone(observed.pid);
      await assertGone(observed.descendant);
    } finally { rmSync(input.root, { recursive: true, force: true }); }
  }
});
