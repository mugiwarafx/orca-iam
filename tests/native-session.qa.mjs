import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { readNativeSessionMetadataAt } from '../src/host/native-session-metadata.ts';
import { parseAccountRosterJson, parseRosterResponse } from '../src/core/identity.ts';
import { projectOpenAgents, compareAgentObservation, revealConflict } from '../src/core/agents.ts';
import { parsePolicy, evaluate } from '../src/core/policy.ts';

const quote = (value) => "'" + value.replace(/'/g, "''") + "'";
const shellQuote = (value) => "'" + value.replace(/'/g, "'\\''") + "'";
const marker = 'IAM_NATIVE_SYNTHETIC_PRIVATE_7a2c';
function fixture(kind = 'worktree', pathSuffix = 'workspace') {
  const root = mkdtempSync(new URL('./.native-fixture-', import.meta.url));
  const profilePath = join(root, 'profile');
  const homePath = join(root, 'synthetic-home');
  mkdirSync(profilePath);
  mkdirSync(homePath);
  const database = join(profilePath, 'agent-session-domain.db');
  const target = { workspaceId: 'identity:native-fixture', projectId: 'native-project', path: join(root, pathSuffix), kind };
  const rawWorkspace = `${target.projectId}::${target.path}`;
  const sql = (text) => {
    const result = spawnSync('/usr/bin/sqlite3', [database, text], { encoding: 'utf8' });
    assert.equal(result.status, 0, 'synthetic SQLite fixture creation');
  };
  sql('CREATE TABLE agent_session_records(session_id TEXT PRIMARY KEY,record_json TEXT NOT NULL);' +
    'CREATE TABLE agent_session_tabs(tab_id TEXT PRIMARY KEY,session_id TEXT,position INTEGER);' +
    'CREATE TABLE journal_items(secret TEXT);' + `INSERT INTO journal_items VALUES(${quote(marker)});`);
  let position = 0;
  const add = (record, tabId = `tab-${record.sessionId}`) => {
    sql(`INSERT INTO agent_session_records VALUES(${quote(record.sessionId)},${quote(JSON.stringify(record))});` +
      `INSERT INTO agent_session_tabs VALUES(${quote(tabId)},${quote(record.sessionId)},${position++});`);
    return tabId;
  };
  const record = (sessionId = 'native-session-fixture', provider = 'claude') => ({
    schemaVersion: 2, sessionId, provider, conversationName: `Synthetic ${sessionId}`,
    location: { executionHostId: 'local', wslDistro: null, workspaceId: rawWorkspace, workspaceKind: 'git-worktree' },
    lease: { sessionId, runtimeKind: 'native', runtimeFence: 4, claimStatus: 'live', unreconciled: false,
      ownerProcess: { hostId: 'local', spawnToken: 'spawn-fixture-4' } },
    acquiredAccount: { version: 1, hostId: 'local', sessionId, scope: ['local', '', rawWorkspace].join('\0'),
      context: null, fence: 4, observedThroughFence: 4, generation: 'generation-fixture', spawnToken: 'spawn-fixture-4',
      recipe: { route: 'managed', accountId: 'managed-native-a', home: join(profilePath, 'claude-profiles/managed-native-a/home') } },
    launchedAccount: { fence: 4, route: 'managed', accountId: 'managed-native-a',
      accountHome: { variable: 'CLAUDE_CONFIG_DIR', path: join(profilePath, 'claude-profiles/managed-native-a/home') } },
    launchEnv: { SYNTHETIC_TOKEN: marker }, launchArgs: [marker],
  });
  return { root, profilePath, homePath, database, target, rawWorkspace, add, record, sql };
}
const read = (input, options = {}, targets = [input.target]) => readNativeSessionMetadataAt(targets, {
  profilePath: input.profilePath, homePath: input.homePath,
}, options);
const digest = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');

test('native title baseline returns projected tab metadata only and leaves the database unchanged', async () => {
  const input = fixture();
  try {
    input.add(input.record());
    const before = { hash: digest(input.database), modified: statSync(input.database).mtimeMs };
    const result = await read(input);
    assert.equal(result.state, 'ok');
    assert.equal(result.rows.length, 1);
    assert.equal(result.rows[0].title, 'Synthetic native-session-fixture');
    assert.deepEqual(result.rows[0].account, { kind: 'unknown', accountId: null, evidence: 'none', owner: 'unknown' });
    assert(!JSON.stringify(result).includes(marker));
    assert(!JSON.stringify(result).includes(input.profilePath));
    assert.deepEqual({ hash: digest(input.database), modified: statSync(input.database).mtimeMs }, before);
  } finally { rmSync(input.root, { recursive: true, force: true }); }
});

test('native acquired receipts match their session, scope and live lease or retained saved fence', async () => {
  const input = fixture();
  try {
    input.add(input.record('live'));
    const saved = input.record('saved');
    saved.lease.runtimeFence = 7;
    saved.lease.claimStatus = 'released';
    saved.lease.ownerProcess = null;
    saved.acquiredAccount.observedThroughFence = 7;
    input.add(saved);
    const mismatches = [
      ['session', (r) => { r.acquiredAccount.sessionId = 'other'; }],
      ['scope', (r) => { r.acquiredAccount.scope = 'other'; }],
      ['other-workspace', (r) => { r.acquiredAccount.scope += '-other'; }],
      ['scope-suffix', (r) => { r.acquiredAccount.scope += '\0other'; }],
      ['host', (r) => { r.acquiredAccount.hostId = 'ssh:other'; }],
      ['fence', (r) => { r.acquiredAccount.observedThroughFence = 3; }],
      ['token', (r) => { r.acquiredAccount.spawnToken = 'other'; }],
      ['token-suffix', (r) => { r.acquiredAccount.spawnToken += '\0other'; }],
      ['extra', (r) => { r.acquiredAccount.extra = marker; }],
      ['recipe', (r) => { r.acquiredAccount.recipe.extra = marker; }],
      ['unreconciled', (r) => { r.lease.unreconciled = true; }],
      ['managed-id', (r) => { r.acquiredAccount.recipe.accountId = '../untrusted'; }],
    ];
    for (const [name, mutate] of mismatches) {
      const row = input.record(name); mutate(row); input.add(row);
    }
    const result = await read(input, { includeAccounts: true });
    assert.equal(result.state, 'ok');
    const rows = new Map(result.rows.map((row) => [row.sessionId, row]));
    assert.deepEqual(rows.get('live').account, { kind: 'managed', accountId: 'managed-native-a', evidence: 'acquired-receipt', owner: 'live' });
    assert.deepEqual(rows.get('saved').account, { kind: 'managed', accountId: 'managed-native-a', evidence: 'acquired-receipt', owner: 'saved' });
    for (const [name] of mismatches) assert.equal(rows.get(name)?.account.kind, 'unknown', name);
    assert(!JSON.stringify(result).includes(marker));
  } finally { rmSync(input.root, { recursive: true, force: true }); }
});

test('a restored Claude chat warns for a mismatched profile without substituting the active login', async () => {
  const input = fixture('folder');
  try {
    const original = input.record('restored');
    const home = original.acquiredAccount.recipe.home;
    input.add(original);
    const older = input.record('home-only');
    delete older.acquiredAccount;
    delete older.launchedAccount.accountId;
    input.add(older);
    const invalid = input.record('invalid');
    invalid.acquiredAccount.scope += '-another-workspace';
    input.add(invalid);
    const saved = { id: 'managed-native-a', home, email: 'saved@example.invalid',
      authMethod: 'subscription-oauth', createdAt: 1, updatedAt: 2, lastAuthenticatedAt: 3 };
    const current = { ...saved, id: 'other', email: 'different@example.invalid', home: join(input.profilePath, 'other') };
    const conflict = { ...saved, needsSignIn: true, mismatchedLogin: {
      email: current.email, organizationUuid: null, organizationName: marker
    } };
    const scan = async (first, second = current) => {
      const { roster, conflicts } = parseRosterResponse('claude', JSON.stringify({ id: 'fixture-roster', ok: true,
        _meta: { runtimeId: 'fixture-runtime' }, result: { activeAccountId: second.id, accounts: [first, second] } }), true);
      const native = await read(input, { includeAccounts: true, rosters: [roster] });
      assert.equal(native.state, 'ok');
      const snapshot = projectOpenAgents({
        context: { workspaceId: input.target.workspaceId, branch: null, displayName: 'Synthetic workspace', terminals: [] },
        workspaces: { workspaces: [{ id: input.target.workspaceId, projectId: input.target.projectId, name: 'Synthetic workspace',
          kind: input.target.kind, path: input.target.path, branch: null, hostId: 'local' }], truncated: false },
        batches: [{ workspaceId: input.target.workspaceId, agents: { agents: [] }, terminals: { terminals: [], truncated: false } }],
        nativeRows: native.rows, rosters: [roster],
      });
      const get = sessionId => snapshot.rows.find(row => row.details.sessionId === sessionId);
      const pair = sessionId => revealConflict({ sessionId, tabId: 'tab-' + sessionId, terminalId: null },
        snapshot, native.rows, [], conflicts ?? new Map());
      return { snapshot, get, pair };
    };
    const flagged = await scan(conflict);
    assert.doesNotMatch(JSON.stringify(flagged.snapshot), /@example|managed-native-a|claude-profiles/);
    for (const id of ['restored', 'home-only']) {
      assert.equal(flagged.get(id).account.state, 'profile-conflict');
      assert.deepEqual(flagged.pair(id), { key: flagged.get(id).key, savedEmail: saved.email, loginEmail: current.email });
    }
    assert.equal(flagged.get('invalid').account.state, 'unavailable');
    assert.equal(flagged.pair('invalid'), null);
    const ambiguous = await scan(conflict, { ...current, home });
    assert.equal(ambiguous.get('home-only').account.state, 'unavailable');
    assert.equal(ambiguous.pair('home-only'), null);
    const expired = await scan({ ...saved, needsSignIn: true });
    const waiting = expired.get('restored');
    assert.deepEqual(waiting.account, { state: 'sign-in-required', email: null, evidence: null });
    assert.equal(waiting.details.accountId, null);
    assert.equal(expired.pair('restored'), null);
    assert.doesNotMatch(JSON.stringify(expired.snapshot), /@example|managed-native-a|claude-profiles/);
    const restricted = parsePolicy({ version: 1, mode: 'enforce', projects: [{ projectId: input.target.projectId,
      providers: [{ provider: 'claude', accounts: [{ email: saved.email }] }] }] });
    assert.deepEqual(compareAgentObservation(restricted, { projectId: input.target.projectId, provider: 'claude',
      account: waiting.account, accountId: null }), { outcome: 'unknown', reason: 'account-unavailable' });
    const recovered = await scan(saved);
    assert.equal(recovered.get('restored').account.email, saved.email);
    assert.equal(recovered.pair('restored'), null);
  } finally { rmSync(input.root, { recursive: true, force: true }); }
});

test('home-only Codex records distinguish exact system and roster-backed managed profiles', async () => {
  const input = fixture();
  try {
    const add = (name, path, route = null) => {
      const record = input.record(name, 'codex');
      delete record.acquiredAccount;
      record.launchedAccount = { fence: 4, ...(route ? { route } : {}), accountHome: { variable: 'CODEX_HOME', path } };
      input.add(record);
    };
    add('system', join(input.homePath, '.codex'), 'system');
    add('managed', join(input.profilePath, 'codex-accounts/roster-id/home'), 'managed');
    add('unknown', join(input.profilePath, 'codex-accounts/absent-id/home'), 'managed');
    add('lookalike', join(input.homePath, '.codex-other'), 'system');
    const roster = { provider: 'codex', state: 'ready', reason: 'roster-ready', byAccountId: { 'roster-id': 'member@example.invalid' },
      managedHomes: [], systemEmail: 'system-now@example.invalid', systemHome: null };
    const result = await read(input, { includeAccounts: true, rosters: [roster] });
    assert.equal(result.state, 'ok');
    const rows = new Map(result.rows.map((row) => [row.sessionId, row]));
    assert.equal(rows.get('system').account.kind, 'system');
    assert.equal(rows.get('system').account.accountId, null);
    assert.equal(rows.get('managed').account.accountId, 'roster-id');
    assert.equal(rows.get('unknown').account.kind, 'unknown');
    assert.equal(rows.get('lookalike').account.kind, 'unknown');
    assert(!JSON.stringify(result).includes('system-now@example.invalid'));
  } finally { rmSync(input.root, { recursive: true, force: true }); }
});

test('registered folder projects retain their raw worktree scope and safe SQL quoting', async () => {
  const input = fixture('folder', "workspace català '); DROP TABLE agent_session_records;--");
  try {
    input.add(input.record());
    const remote = input.record('remote'); remote.location.executionHostId = 'ssh:fixture'; input.add(remote);
    const wsl = input.record('wsl'); wsl.location.wslDistro = 'Fixture'; input.add(wsl);
    const unrelated = input.record('unrelated'); unrelated.location.workspaceId = 'another::/synthetic'; input.add(unrelated);
    const suffix = input.record('suffix'); suffix.location.workspaceId += '\0other'; input.add(suffix);
    const result = await read(input, { includeAccounts: true });
    assert.equal(result.state, 'ok');
    assert.equal(result.rows.length, 1);
    assert.equal(result.rows[0].account.kind, 'managed');
    input.sql("SELECT count(*) FROM agent_session_records;");
    assert.equal(result.truncated, false);
  } finally { rmSync(input.root, { recursive: true, force: true }); }
});

test('missing/symlink databases, ambiguous targets and cancellation cannot read a profile', async () => {
  const input = fixture();
  try {
    const aborted = new AbortController(); aborted.abort();
    assert.deepEqual(await read(input, { signal: aborted.signal }), { state: 'unavailable', reason: 'cancelled' });
    assert.equal((await read(input, {}, [input.target, input.target])).state, 'unsupported');
    const external = join(input.root, 'external.db');
    input.sql('SELECT 1;');
    const bytes = readFileSync(input.database);
    rmSync(input.database);
    assert.equal((await read(input)).state, 'unsupported');
    writeFileSync(external, bytes);
    symlinkSync(external, input.database);
    assert.equal((await read(input)).state, 'unsupported');
    assert.deepEqual(readFileSync(external), bytes);
  } finally { rmSync(input.root, { recursive: true, force: true }); }
});

test('scoped SQL travels through stdin and lease secrets never appear in SQLite stdout', async () => {
  const input = fixture();
  try {
    input.add(input.record());
    const executable = join(input.root, 'sqlite fixture ; inert');
    const argv = join(input.root, 'argv');
    const query = join(input.root, 'query');
    const output = join(input.root, 'output');
    writeFileSync(executable, '#!/bin/sh\nset -eu\n' +
      `printf '%s\\n' "$@" > ${shellQuote(argv)}\n` +
      `cat > ${shellQuote(query)}\n` +
      `/usr/bin/sqlite3 "$@" < ${shellQuote(query)} > ${shellQuote(output)}\n` +
      `cat ${shellQuote(output)}\n`);
    chmodSync(executable, 0o755);
    const result = await readNativeSessionMetadataAt([input.target], {
      profilePath: input.profilePath, homePath: input.homePath, executable,
    }, { includeAccounts: true });
    assert.equal(result.state, 'ok');
    assert.equal(result.rows[0].account.kind, 'managed');
    assert(!readFileSync(argv, 'utf8').includes(input.target.path));
    assert(readFileSync(query, 'utf8').includes(quote(input.rawWorkspace)));
    const raw = readFileSync(output, 'utf8');
    assert(!raw.includes('spawn-fixture-4'));
    assert(!raw.includes('generation-fixture'));
    assert(!raw.includes('acquiredScope"'));
    assert(!raw.includes(marker));
    assert.equal(JSON.parse(raw)[0].acquiredScopeMatches, 1);
    assert.equal(JSON.parse(raw)[0].tokensMatch, 1);
  } finally { rmSync(input.root, { recursive: true, force: true }); }
});

test('native reader limits malformed output, excessive bytes, failing commands and deadlines', async () => {
  const input = fixture();
  try {
    for (const [name, program, bounds, reason] of [
      ['malformed', "printf '%s' 'not JSON'", {}, 'unavailable'],
      ['excess', "printf '%s' '[12345678901234567890]'", { maxBytes: 8 }, 'output-limit'],
      ['failure', 'exit 2', {}, 'unavailable'],
      ['deadline', 'sleep 10', { timeoutMs: 50 }, 'timeout'],
    ]) {
      const executable = join(input.root, name);
      writeFileSync(executable, '#!/bin/sh\ncat >/dev/null\n' + program + '\n');
      chmodSync(executable, 0o755);
      const result = await readNativeSessionMetadataAt([input.target], {
        profilePath: input.profilePath, executable, ...bounds,
      });
      assert.deepEqual(result, { state: 'unavailable', reason });
    }
  } finally { rmSync(input.root, { recursive: true, force: true }); }
});

test('duplicate record members and incompatible record versions cannot supply native attribution', async () => {
  const input = fixture();
  try {
    const duplicate = input.record('duplicate');
    input.add(duplicate);
    const text = JSON.stringify(duplicate).replace('"schemaVersion":2', '"schemaVersion":2,"schemaVersion":2');
    input.sql(`UPDATE agent_session_records SET record_json=${quote(text)} WHERE session_id='duplicate';`);
    const future = input.record('future'); future.schemaVersion = 3; input.add(future);
    const result = await read(input, { includeAccounts: true });
    assert.equal(result.state, 'ok');
    assert.equal(result.rows.length, 0);
    assert.equal(result.truncated, true);
  } finally { rmSync(input.root, { recursive: true, force: true }); }
});

test('real native projection joins exact managed roster IDs while launch decisions still require proof', async () => {
  const input = fixture('folder');
  try {
    input.add(input.record());
    const roster = parseAccountRosterJson('claude', JSON.stringify({ id: 'fixture-roster', ok: true,
      _meta: { runtimeId: 'fixture-runtime' }, result: { activeAccountId: 'different-selected-id', accounts: [
        { id: 'managed-native-a', email: 'native@example.invalid', authMethod: 'subscription-oauth', createdAt: 1, updatedAt: 2, lastAuthenticatedAt: 3 },
        { id: 'different-selected-id', email: 'selected@example.invalid', authMethod: 'subscription-oauth', createdAt: 1, updatedAt: 2, lastAuthenticatedAt: 3 },
      ] } }));
    assert.equal(roster.state, 'ready');
    const native = await read(input, { includeAccounts: true, rosters: [roster] });
    assert.equal(native.state, 'ok');
    const snapshot = projectOpenAgents({
      context: { workspaceId: input.target.workspaceId, branch: null, displayName: 'Synthetic workspace', terminals: [] },
      workspaces: { workspaces: [{ id: input.target.workspaceId, projectId: input.target.projectId, name: 'Synthetic workspace',
        kind: input.target.kind, path: input.target.path, branch: null, hostId: 'local' }], truncated: false },
      batches: [{ workspaceId: input.target.workspaceId, agents: { agents: [] }, terminals: { terminals: [], truncated: false } }],
      nativeRows: native.rows, rosters: [roster],
    });
    assert.equal(snapshot.state, 'ready');
    const row = snapshot.rows[0];
    assert.equal(row.account.email, 'native@example.invalid');
    assert.equal(row.account.evidence, 'last-launch');
    assert(!JSON.stringify(snapshot).includes(input.profilePath));
    assert(!JSON.stringify(snapshot).includes('selected@example.invalid'));
    for (const mode of ['audit', 'enforce']) {
      const policy = parsePolicy({ version: 1, mode, projects: [{ projectId: input.target.projectId,
        providers: [{ provider: 'claude', accounts: [{ email: row.account.email }] }] }] });
      assert.equal(compareAgentObservation(policy, { projectId: input.target.projectId, provider: row.provider,
        account: row.account, accountId: row.details.accountId }).outcome, 'observed-match');
      assert.deepEqual(evaluate(policy, { projectId: input.target.projectId, provider: 'claude' }), {
        effect: mode === 'audit' ? 'would-deny' : 'deny', reason: 'identity-unverified',
      });
    }
  } finally { rmSync(input.root, { recursive: true, force: true }); }
});
