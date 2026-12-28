import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { createWorker } from './worker'
import type { AccountRoster } from './core/identity'

const PROJECT = 'repo-fixture-project'
const WORKSPACE = 'identity:fixture-workspace'
const context = { workspaceId: WORKSPACE, branch: '', displayName: 'Example project', terminals: [] }
const workspace = { id: WORKSPACE, kind: 'folder', name: 'Example project', project: 'Example project', projectId: PROJECT, path: '/fixture/project', branch: null, hostId: 'local' }
const policy = { version: 1, mode: 'enforce', projects: [{ projectId: PROJECT, providers: [{ provider: 'claude', accounts: [{ email: 'allowed@example.invalid' }] }] }] }
const roster: AccountRoster = { provider: 'claude', state: 'ready', byAccountId: { 'fixture-account': 'other@example.invalid' },
  managedHomes: [], systemEmail: null, systemHome: null, reason: 'roster-ready' }

async function start(conflicting = false) {
  let rosterReads = 0
  let nativeReads = 0
  const privateReads: boolean[] = []
  const host = mockHost({ settings: { policy: JSON.stringify(policy) }, results: {
    'workspace.readContext': context,
    'workspace.list': { workspaces: [workspace], truncated: false },
    'agents.list': { agents: [{ terminalId: 'fixture-terminal', title: 'Review project notes', agent: 'claude', state: 'working', stateStartedAt: 0, sessionId: 'fixture-session' }] },
    'terminal.list': { terminals: [{ id: 'fixture-terminal', title: 'Review project notes' }], truncated: false }
  } })
  const worker = await mountWorker({ default: createWorker(async () => ({ state: 'unsupported', reason: 'unsupported-host' }), {
    readNative: async (_targets, options) => {
      nativeReads += 1
      return { state: 'ok', rows: [{ workspaceId: WORKSPACE, rowId: 'fixture-tab', sessionId: 'fixture-native-session', provider: 'claude', title: 'Draft release notes',
        account: options?.includeAccounts ? { kind: 'managed', accountId: 'fixture-account', evidence: 'launch-record', owner: 'live' }
          : { kind: 'unknown', accountId: null, evidence: 'none', owner: 'unknown' } }], truncated: false }
    },
    readRoster: async (_provider, options) => {
      rosterReads += 1
      privateReads.push(options?.includeConflicts === true)
      if (!conflicting) return { state: 'ok', roster }
      return { state: 'ok', roster: { ...roster, byAccountId: {},
        managedHomes: [{ accountId: 'fixture-account', home: '/fixture/managed', loginMismatch: true }] },
        conflicts: options?.includeConflicts ? new Map([
          ['fixture-account', { savedEmail: 'saved@example.invalid', loginEmail: 'signin@example.invalid' }],
          ['other-account', { savedEmail: 'hidden@example.invalid', loginEmail: 'unrelated@example.invalid' }]
        ]) : undefined }
    },
    readClaudeProfiles: async () => ({ state: 'ok', matches: [{ workspaceId: WORKSPACE, terminalId: 'fixture-terminal', sessionId: 'fixture-session', provider: 'claude', email: 'other@example.invalid', accountId: 'fixture-account', source: 'session-profile' }], partial: false })
  }) }, { host })
  return { worker, host, reads: () => ({ rosterReads, nativeReads }), privateReads }
}

test('only the exact flagged native chat can reveal a pair with a fresh scoped account read', async () => {
  const { worker, host, privateReads } = await start(true)
  const scope = { detectAccounts: true, expectedProjectId: PROJECT }
  const target = { sessionId: 'fixture-native-session', tabId: 'fixture-tab', terminalId: null }
  const reveal = { ...scope, revealConflict: target }
  const caller = { panel: 'status' }
  try {
    for (const input of [{ ...reveal, detectAccounts: false }, { ...reveal, revealConflict: { ...target, accountId: 'other-account' } },
      { ...reveal, revealConflict: { ...target, terminalId: 'fixture-terminal' } }, { detectAccounts: true, revealConflict: target }]) {
      assert.equal((await worker.request('iam.agents.list', input, caller)).error, 'invalid-request')
    }
    assert.equal((await worker.request('iam.agents.list', reveal, { panel: 'other' })).error, 'invalid-request')
    assert.equal((await worker.request('iam.agents.list', { ...reveal, expectedProjectId: 'different-project' }, caller)).error, 'stale')
    assert.deepEqual(privateReads, [])
    const scan = await worker.request('iam.agents.list', scope, caller)
    const row = scan.snapshot.rows.find(item => item.surface === 'native')!
    assert.equal(row.account.state, 'profile-conflict')
    assert.equal(row.details.accountId, null)
    assert.equal(scan.observations[row.key]?.outcome, 'unknown')
    assert.equal(JSON.stringify(scan).includes('@'), false)
    const { revealedConflict, ...again } = await worker.request('iam.agents.list', reveal, caller)
    assert.deepEqual(revealedConflict, { key: row.key, savedEmail: 'saved@example.invalid', loginEmail: 'signin@example.invalid' })
    assert.deepEqual(again, scan)
    assert.deepEqual(privateReads, [false, true])
    const stale = await worker.request('iam.agents.list', { ...reveal, revealConflict: { ...target, sessionId: 'replaced-session' } }, caller)
    assert.equal(stale.revealedConflict, undefined)
    assert.deepEqual(await worker.request('iam.agents.list', scope, caller), scan)
    assert.deepEqual(privateReads, [false, true, true, false])
    assert.equal(host.callsOf('settings.set').length, 0)
    assert.equal(JSON.stringify([worker.posts, worker.logs, await worker.request('iam.status')]).includes('@'), false)
    await worker.hooks.fire('agent.launch.before', { agent: 'claude', workspaceId: WORKSPACE, workspaceKind: 'folder', command: 'claude', env: {} })
    assert.deepEqual((await worker.request('iam.status')).latest, { effect: 'deny', reason: 'identity-unverified' })
  } finally { await worker.deactivate() }
})

test('baseline includes native titles without account queries; explicit detection marks observed violations', async () => {
  const { worker, reads } = await start()
  try {
    assert.deepEqual(reads(), { nativeReads: 0, rosterReads: 0 })
    const baseline = await worker.request('iam.agents.list', { detectAccounts: false }, { panel: 'status' })
    assert.equal(baseline.snapshot.rows.length, 2)
    assert.equal(baseline.snapshot.rows.some((row) => row.title === 'Draft release notes'), true)
    assert.equal(baseline.snapshot.rows.every((row) => row.account.email === null), true)
    assert.equal(reads().rosterReads, 0)
    const detected = await worker.request('iam.agents.list', { detectAccounts: true, expectedProjectId: PROJECT }, { panel: 'status' })
    assert.equal(detected.snapshot.rows.every((row) => row.account.email === 'other@example.invalid'), true)
    assert.equal(Object.values(detected.observations).every((item) => item.outcome === 'violation'), true)
    assert.equal(reads().rosterReads, 1)
    const shared = JSON.stringify([worker.logs, worker.posts, await worker.request('iam.status'), await worker.command('iam.status')])
    assert.equal(shared.includes('other@example.invalid'), false)
    const before = reads()
    await worker.hooks.fire('agent.launch.before', { agent: 'claude', workspaceId: WORKSPACE, workspaceKind: 'folder', command: 'claude', env: {} })
    assert.deepEqual(reads(), before)
    assert.deepEqual((await worker.request('iam.status')).latest, { effect: 'deny', reason: 'identity-unverified' })
    assert.deepEqual(worker.refusals, [])
  } finally { await worker.deactivate() }
})

test('cross-project expectations and arbitrary request inputs refuse before metadata or roster access', async () => {
  const { worker, reads } = await start()
  try {
    assert.equal((await worker.request('iam.agents.list', { detectAccounts: true, expectedProjectId: 'another-project' }, { panel: 'status' })).error, 'stale')
    assert.equal((await worker.request('iam.agents.list', { detectAccounts: true, projectId: PROJECT } as never, { panel: 'status' })).error, 'invalid-request')
    assert.deepEqual(reads(), { nativeReads: 0, rosterReads: 0 })
  } finally { await worker.deactivate() }
})

test('only status events in the observed project publish refresh signals', async () => {
  const { worker, reads } = await start()
  try {
    await worker.request('iam.agents.list', { detectAccounts: false }, { panel: 'status' })
    const before = worker.posts.filter(({ event }) => event === 'iam.agents.changed').length
    await worker.emit('agent.status.changed', { workspaceId: 'unrelated', paneKey: 'fixture-pane', state: 'working', receivedAt: 1 })
    assert.equal(worker.posts.filter(({ event }) => event === 'iam.agents.changed').length, before)
    await worker.emit('agent.status.changed', { workspaceId: WORKSPACE, paneKey: 'fixture-pane', state: 'working', receivedAt: 1 })
    assert.equal(worker.posts.filter(({ event }) => event === 'iam.agents.changed').length, before + 1)
    assert.equal(reads().rosterReads, 0)
  } finally { await worker.deactivate() }
})

test('project policy editor requires validation, preserves other rules and mode, and refuses stale saves', async () => {
  const { worker, host } = await start()
  const other = { projectId: 'other-fixture-project', providers: [{ provider: 'codex', accounts: [{ email: 'unrelated@example.invalid' }] }] }
  host.respond('settings.get', { settings: { policy: JSON.stringify({ ...policy, projects: [...policy.projects, other] }) } })
  try {
    assert.equal((await worker.request('iam.policy.read', undefined, { panel: 'status' })).state, 'ready')
    const opened = await worker.request('iam.policy.read', null as never, { panel: 'status' })
    assert.equal(opened.state, 'ready')
    assert.equal(JSON.stringify(opened).includes('unrelated@example.invalid'), false)
    if (opened.state !== 'ready') return
    const providersJson = '[{"provider":"codex","accounts":"any"}]'
    assert.equal(host.callsOf('settings.set').length, 0)
    const validation = await worker.request('iam.policy.validate', { version: opened.version, providersJson }, { panel: 'status' })
    assert.equal(validation.state, 'valid')
    assert.equal(host.callsOf('settings.set').length, 0)
    if (validation.state !== 'valid') return
    // A detected external update refuses instead of overwriting another project's rule.
    host.respond('settings.get', { settings: { policy: JSON.stringify({ ...policy, projects: [...policy.projects, { ...other, providers: [] }] }) } })
    assert.equal((await worker.request('iam.policy.save', { version: opened.version, providersJson, validationToken: validation.validationToken }, { panel: 'status' })).state, 'stale')
    assert.equal(host.callsOf('settings.set').length, 0)
    // Fresh read/validation then one explicit write, against the in-memory stand-in only.
    host.respond('settings.get', { settings: { policy: JSON.stringify({ ...policy, projects: [...policy.projects, other] }) } })
    const fresh = await worker.request('iam.policy.read', undefined, { panel: 'status' })
    if (fresh.state !== 'ready') throw new Error('Expected scoped editor')
    const valid = await worker.request('iam.policy.validate', { version: fresh.version, providersJson }, { panel: 'status' })
    if (valid.state !== 'valid') throw new Error('Expected valid scoped draft')
    assert.equal((await worker.request('iam.policy.save', { version: fresh.version, providersJson, validationToken: valid.validationToken }, { panel: 'status' })).state, 'saved')
    const call = host.callsOf('settings.set')[0] as { key: string; value: string }
    const saved = JSON.parse(call.value)
    assert.equal(saved.mode, 'enforce')
    assert.deepEqual(saved.projects.find((item: { projectId: string }) => item.projectId === other.projectId), other)
    assert.deepEqual(saved.projects.find((item: { projectId: string }) => item.projectId === PROJECT).providers, [{ provider: 'codex', accounts: 'any' }])
    assert.equal(host.callsOf('settings.set').length, 1)
  } finally { await worker.deactivate() }
})

test('renaming a terminal in the same workspace does not invalidate project scope', async () => {
  const { worker, reads } = await start()
  try {
    await worker.emit('workspace.changed', { context })
    await worker.request('iam.agents.list', { detectAccounts: false }, { panel: 'status' })
    const count = () => worker.posts.filter(({ event }) => event === 'iam.agents.invalidated').length
    const before = count()
    await worker.emit('workspace.changed', { context: { ...context, terminals: [{ id: 'fixture-terminal', title: 'New title' }] } })
    assert.equal(count(), before)
    await worker.emit('agent.status.changed', { workspaceId: WORKSPACE, paneKey: 'fixture-pane', state: 'done', receivedAt: 2 })
    assert.ok(worker.posts.some(({ event }) => event === 'iam.agents.changed'))
    await worker.emit('workspace.changed', { context: { ...context, workspaceId: 'other-workspace' } })
    assert.equal(count(), before + 1)
    assert.equal(reads().rosterReads, 0)
  } finally { await worker.deactivate() }
})

test('auto-detect stores only a boolean setting and never starts an account read in the worker', async () => {
  const { worker, host, reads } = await start()
  try {
    const before = reads()
    assert.deepEqual(await worker.request('iam.auto-detect.set', 'true' as never, { panel: 'status' }), { saved: false })
    assert.deepEqual(await worker.request('iam.auto-detect.set', true, { panel: 'other' }), { saved: false })
    assert.equal(host.callsOf('settings.set').length, 0)
    for (const flag of [true, false]) {
      assert.deepEqual(await worker.request('iam.auto-detect.set', flag, { panel: 'status' }), { saved: true })
      assert.deepEqual(host.callsOf('settings.set').at(-1), { key: 'autoDetectAccounts', value: flag })
    }
    assert.deepEqual(reads(), before)
  } finally { await worker.deactivate() }
})
