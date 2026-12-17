import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { SelectedIdentity } from './core/identity'
import type { IdentityCliResult, IdentityReader } from './host/orca-account-cli'
import { createWorker } from './worker'

const PROJECT = 'repo-identity-fixture'
const WORKSPACE = 'identity:local-identity-fixture'
const selected: SelectedIdentity = Object.freeze({
  provider: 'claude', kind: 'managed', accountId: 'fixture-managed-account',
  email: 'fixture-member@example.invalid', reason: 'managed-selection'
})
const policy = (mode: 'audit' | 'enforce' = 'enforce') => ({
  version: 1, mode, projects: [{ projectId: PROJECT, providers: [
    { provider: 'claude', accounts: [{ accountId: 'fixture-managed-account' }] }
  ] }]
})
const workspace = (overrides: Record<string, unknown> = {}) => ({
  id: WORKSPACE, kind: 'worktree', name: 'Fixture workspace', project: 'Fixture project',
  projectId: PROJECT, path: '/fixture/workspace', branch: 'fixture', hostId: 'local', ...overrides
})
const context = (workspaceId = WORKSPACE) => ({ workspaceId, branch: 'fixture', displayName: 'Fixture workspace', terminals: [] })
const launch = { agent: 'claude', workspaceId: WORKSPACE, workspaceKind: 'worktree' as const, command: 'claude --fixture', env: {} }

async function start(reader: IdentityReader, value: unknown = policy(), results: Record<string, unknown> = {}) {
  const host = mockHost({
    settings: { policy: JSON.stringify(value) },
    results: {
      'workspace.readContext': context(),
      'workspace.list': { workspaces: [workspace()], truncated: false },
      ...results
    }
  })
  const worker = await mountWorker({ default: createWorker(reader) }, { host })
  return { worker, host }
}

test('account lookup is explicit and never authorizes a launch, in audit or enforce', async () => {
  for (const mode of ['audit', 'enforce'] as const) {
    let reads = 0
    const { worker } = await start(async () => { reads += 1; return { state: 'ok', selection: selected } }, policy(mode))
    try {
      await worker.request('iam.status')
      await worker.command('iam.status')
      assert.equal(reads, 0)
      const check = await worker.request('iam.selection.check', { provider: 'claude' }, { panel: 'status' })
      assert.equal(check.state, 'checked')
      if (check.state === 'checked') {
        assert.equal(check.comparison.outcome, 'match')
        assert.deepEqual(check.selection, selected)
      }
      assert.equal(reads, 1)
      const decision = await worker.hooks.fire('agent.launch.before', launch)
      assert.equal(decision.kind, mode === 'audit' ? 'continue' : 'deny')
      assert.deepEqual((await worker.request('iam.status')).latest, {
        effect: mode === 'audit' ? 'would-deny' : 'deny', reason: 'identity-unverified'
      })
      assert.equal(reads, 1)
      const shared = JSON.stringify([worker.posts, worker.logs, await worker.request('iam.status'), await worker.command('iam.status')])
      assert.equal(shared.includes(selected.email!), false)
      assert.equal(shared.includes(selected.accountId!), false)
      assert.deepEqual(worker.refusals, [])
    } finally { await worker.deactivate() }
  }
})

test('selection requests accept only a known panel and a fixed provider', async () => {
  let reads = 0
  const { worker } = await start(async () => { reads += 1; return { state: 'ok', selection: selected } })
  try {
    for (const [input, panel] of [
      [{ provider: 'claude' }, 'another-panel'],
      [{ provider: 'other-provider' }, 'status'],
      [{ provider: 'claude', executable: '/fixture/untrusted' }, 'status'],
      [{ provider: 'claude', identity: selected }, 'status'],
      [null, 'status']
    ] as const) {
      assert.equal((await worker.request('iam.selection.check', input as never, { panel })).state, 'invalid-request')
    }
    assert.equal(reads, 0)
  } finally { await worker.deactivate() }
})

test('remote, unknown, absent, duplicate or truncated focus mappings never query accounts', async () => {
  const cases = [
    { 'workspace.list': { workspaces: [workspace({ hostId: 'ssh:fixture' })], truncated: false } },
    { 'workspace.list': { workspaces: [workspace({ hostId: null })], truncated: false } },
    { 'workspace.list': { workspaces: [workspace({ projectId: null })], truncated: false } },
    { 'workspace.list': { workspaces: [workspace(), workspace()], truncated: false } },
    { 'workspace.list': { workspaces: [workspace()], truncated: true } },
    { 'workspace.readContext': null }
  ]
  for (const results of cases) {
    let reads = 0
    const { worker } = await start(async () => { reads += 1; return { state: 'ok', selection: selected } }, policy(), results)
    try {
      assert.equal((await worker.request('iam.selection.check', { provider: 'claude' }, { panel: 'status' })).state, 'unsupported')
      assert.equal(reads, 0)
    } finally { await worker.deactivate() }
  }
})

test('changed focus or policy discards the observed selectors', async () => {
  for (const change of ['focus', 'policy'] as const) {
    let mutate = (): void => {}
    const { worker, host } = await start(async () => {
      mutate()
      return { state: 'ok', selection: selected }
    })
    mutate = change === 'focus'
      ? () => host.respond('workspace.readContext', context('identity:other-fixture'))
      : () => host.respond('settings.get', { settings: { policy: JSON.stringify(policy('audit')) } })
    try {
      const result = await worker.request('iam.selection.check', { provider: 'claude' }, { panel: 'status' })
      assert.deepEqual(result, { state: 'stale', provider: 'claude' })
      assert.equal(JSON.stringify([result, worker.posts]).includes(selected.email!), false)
    } finally { await worker.deactivate() }
  }
})

test('a workspace event invalidates an in-flight request and aborts its local query', async () => {
  let release!: (result: IdentityCliResult) => void
  let entered!: () => void
  let querySignal: AbortSignal | undefined
  const ready = new Promise<void>((resolve) => { entered = resolve })
  const { worker } = await start(async (_provider, options) => {
    querySignal = options?.signal
    entered()
    return new Promise((resolve) => { release = resolve })
  })
  try {
    const invalidations = worker.posts.filter(({ event }) => event === 'iam.selection.invalidated').length
    const pending = worker.request('iam.selection.check', { provider: 'claude' }, { panel: 'status' })
    await ready
    await worker.emit('workspace.changed', { context: null })
    assert.equal(querySignal?.aborted, true)
    release({ state: 'ok', selection: selected })
    assert.deepEqual(await pending, { state: 'stale', provider: 'claude' })
    const posts = worker.posts.filter(({ event }) => event === 'iam.selection.invalidated')
    assert.equal(posts.length, invalidations + 1)
    assert.ok(posts.every(({ payload }) => JSON.stringify(payload) === '{}'))
    assert.equal(JSON.stringify(worker.posts).includes(selected.accountId!), false)
  } finally { await worker.deactivate() }
})

test('each explicit check reads fresh and an older overlapping result is discarded', async () => {
  const releases: ((result: IdentityCliResult) => void)[] = []
  let entered!: () => void
  let ready = new Promise<void>((resolve) => { entered = resolve })
  const { worker } = await start(async () => {
    entered()
    return new Promise((resolve) => { releases.push(resolve) })
  })
  try {
    const first = worker.request('iam.selection.check', { provider: 'claude' }, { panel: 'status' })
    await ready
    ready = new Promise<void>((resolve) => { entered = resolve })
    const second = worker.request('iam.selection.check', { provider: 'claude' }, { panel: 'status' })
    await ready
    releases[1]!({ state: 'ok', selection: selected })
    assert.equal((await second).state, 'checked')
    releases[0]!({ state: 'ok', selection: selected })
    assert.deepEqual(await first, { state: 'stale', provider: 'claude' })
    assert.equal(releases.length, 2)
  } finally { await worker.deactivate() }
})

test('unknown CLI failures are generic and cannot publish synthetic selectors', async () => {
  const { worker } = await start(async () => { throw new Error(selected.email!) })
  try {
    const result = await worker.request('iam.selection.check', { provider: 'claude' }, { panel: 'status' })
    assert.deepEqual(result, { state: 'unavailable', provider: 'claude' })
    assert.equal(JSON.stringify([result, worker.posts, worker.logs]).includes(selected.email!), false)
  } finally { await worker.deactivate() }
})

test('unrestricted policies cannot expose malformed or wrong-provider reader payloads', async () => {
  for (const observation of [
    { ...selected, provider: 'codex' },
    { ...selected, extra: 'fixture-private-extra' }
  ]) {
    const reader = async () => ({ state: 'ok' as const, selection: observation as SelectedIdentity })
    const { worker } = await start(reader, { version: 1, mode: 'audit', projects: [] })
    try {
      const result = await worker.request('iam.selection.check', { provider: 'claude' }, { panel: 'status' })
      assert.deepEqual(result, { state: 'unavailable', provider: 'claude' })
      const output = JSON.stringify([result, worker.posts, worker.logs, await worker.request('iam.status')])
      assert.equal(output.includes(selected.email!), false)
      assert.equal(output.includes('fixture-private-extra'), false)
    } finally { await worker.deactivate() }
  }
})
