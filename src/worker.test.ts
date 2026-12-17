import { assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import type { PluginHooks } from 'orca/worker'
import * as main from './worker'

const PROJECT = 'repo-fixture-a'
const WORKSPACE = 'identity:fixture-workspace-a'
const auditEmpty = { version: 1, mode: 'audit', projects: [] }
const policy = (mode = 'enforce', accounts: unknown = 'any') => ({
  version: 1, mode,
  projects: [{ projectId: PROJECT, providers: [{ provider: 'codex', accounts }] }]
})
const row = (overrides: Record<string, unknown> = {}) => ({
  id: WORKSPACE, kind: 'worktree', name: 'Fixture workspace',
  projectId: PROJECT, project: 'Fixture project', path: '/fixture/workspace',
  branch: 'fixture', hostId: 'local', ...overrides
})
const project = (overrides: Record<string, unknown> = {}) => ({
  id: PROJECT, name: 'Fixture project', kind: 'git', hostId: 'local',
  path: '/fixture/project', ...overrides
})
const launch = (overrides: Partial<PluginHooks['agent.launch.before']['event']> = {}) => ({
  agent: 'codex', workspaceId: WORKSPACE, workspaceKind: 'worktree' as const,
  command: 'codex --fixture', env: {}, ...overrides
})

async function start(value: unknown = auditEmpty, results: Record<string, unknown> = {}) {
  const host = mockHost({
    settings: { policy: typeof value === 'string' ? value : JSON.stringify(value) },
    results: {
      'workspace.list': { workspaces: [row()], truncated: false },
      'project.list': { projects: [project()], truncated: false },
      ...results
    }
  })
  return mountWorker(main, { host })
}

test('the initial audit policy allows a launch unchanged without project or identity reads', async () => {
  const worker = await start()
  try {
    const event = launch({ workspaceId: null, workspaceKind: null })
    assert.deepEqual(await worker.hooks.fire('agent.launch.before', event), { kind: 'continue', event })
    const status = await worker.request('iam.status')
    assert.equal(status.mode, 'audit')
    assert.equal(status.projectRules, 0)
    assert.deepEqual(status.latest, { effect: 'allow', reason: 'no-rules' })
    assert.equal(worker.host.callsOf('workspace.list').length, 0)
    assert.equal(worker.host.callsOf('project.list').length, 0)
    assert.deepEqual(worker.refusals, [])
  } finally { await worker.deactivate() }
})

test('enforce allows a permitted provider without claiming identity proof', async () => {
  const worker = await start(policy())
  try {
    const focusReads = worker.host.callsOf('workspace.readContext').length
    const event = launch()
    assert.deepEqual(await worker.hooks.fire('agent.launch.before', event), { kind: 'continue', event })
    assert.deepEqual((await worker.request('iam.status')).latest, {
      effect: 'allow', reason: 'account-unrestricted'
    })
    assert.equal(worker.host.callsOf('project.list').length, 0)
    assert.equal(worker.host.callsOf('workspace.readContext').length, focusReads)
    assert.deepEqual(worker.refusals, [])
  } finally { await worker.deactivate() }
})

test('enforce rejects a missing provider with a generic diagnostic', async () => {
  const worker = await start(policy())
  try {
    const decision = await worker.hooks.fire('agent.launch.before', launch({ agent: 'claude' }))
    assert.deepEqual(decision, {
      kind: 'deny', reason: 'IAM denied this launch under the configured project policy.'
    })
    assert.deepEqual((await worker.request('iam.status')).latest, { effect: 'deny', reason: 'provider-denied' })
    assert.deepEqual(worker.logs, [])
  } finally { await worker.deactivate() }
})

test('audit reports would-deny and leaves the launch unchanged', async () => {
  const worker = await start(policy('audit'))
  try {
    const event = launch({ agent: 'claude' })
    assert.deepEqual(await worker.hooks.fire('agent.launch.before', event), { kind: 'continue', event })
    assert.deepEqual((await worker.request('iam.status')).latest, { effect: 'would-deny', reason: 'provider-denied' })
  } finally { await worker.deactivate() }
})

test('account selectors stay unverified even when command and env claim a matching account', async () => {
  const worker = await start(policy('enforce', [{ accountId: 'fixture-account-a' }]))
  try {
    const decision = await worker.hooks.fire('agent.launch.before', launch({
      command: 'codex --account fixture-account-a', env: { ACCOUNT_ID: 'fixture-account-a' }
    }))
    assert.equal(decision.kind, 'deny')
    assert.deepEqual((await worker.request('iam.status')).latest, { effect: 'deny', reason: 'identity-unverified' })
    const feedback = JSON.stringify(worker.posts)
    assert.equal(feedback.includes('fixture-account-a'), false)
    assert.equal(feedback.includes('ACCOUNT_ID'), false)
    assert.deepEqual(worker.logs, [])
    assert.equal(worker.host.calls.some(({ method }) => /secret|agent|terminal/.test(method)), false)
  } finally { await worker.deactivate() }
})

test('invalid, duplicate or oversized JSON blocks even in audit without echoing raw configuration', async () => {
  for (const value of [
    'invalid-fixture-config',
    '{"version":1,"mode":"enforce","mode":"audit","projects":[]}',
    JSON.stringify(auditEmpty) + ' '.repeat(10_000),
    { version: 1, mode: 'audit', projects: [], token: 'fixture-private-value' }
  ]) {
    const worker = await start(value)
    try {
      const decision = await worker.hooks.fire('agent.launch.before', launch())
      assert.equal(decision.kind, 'deny')
      const status = await worker.request('iam.status')
      assert.equal(status.mode, 'invalid')
      assert.deepEqual(status.latest, { effect: 'deny', reason: 'configuration-invalid' })
      assert.equal(JSON.stringify([decision, status, worker.posts, worker.logs]).includes('fixture-private-value'), false)
      assert.equal(worker.host.callsOf('workspace.list').length, 0)
    } finally { await worker.deactivate() }
  }
})

test('a missing setting is refused without an allow-by-default fallback', async () => {
  const worker = await mountWorker(main, { host: mockHost({ settings: {} }) })
  try {
    assert.equal((await worker.hooks.fire('agent.launch.before', launch())).kind, 'deny')
    const status = await worker.request('iam.status')
    assert.equal(status.mode, 'invalid')
    assert.deepEqual(status.latest, { effect: 'deny', reason: 'configuration-invalid' })
  } finally { await worker.deactivate() }
})

test('a settings or workspace host failure denies rather than opening access', async () => {
  for (const result of [
    { 'settings.get': hostError('unavailable', 'fixture-private-host-detail') },
    { 'workspace.list': hostError('unavailable', 'fixture-private-host-detail') }
  ]) {
    const worker = await start(policy('audit'), result)
    try {
      const decision = await worker.hooks.fire('agent.launch.before', launch())
      assert.equal(decision.kind, 'deny')
      assert.equal(JSON.stringify([decision, worker.posts, worker.logs]).includes('fixture-private-host-detail'), false)
    } finally { await worker.deactivate() }
  }
})

test('the hook scopes the launched workspace and never the focused workspace', async () => {
  const worker = await start(policy(), {
    'workspace.list': { workspaces: [row({ projectId: 'repo-fixture-unlisted' })], truncated: false },
    'workspace.readContext': { workspaceId: 'identity:some-other-workspace', branch: '', displayName: 'Other fixture', terminals: [] }
  })
  try {
    const focusReads = worker.host.callsOf('workspace.readContext').length
    const event = launch({ agent: 'claude' })
    assert.deepEqual(await worker.hooks.fire('agent.launch.before', event), { kind: 'continue', event })
    assert.deepEqual((await worker.request('iam.status')).latest, { effect: 'allow', reason: 'project-unrestricted' })
    assert.equal(worker.host.callsOf('workspace.readContext').length, focusReads)
  } finally { await worker.deactivate() }
})

test('missing, null, duplicate or truncated exact workspace mappings stay unknown', async () => {
  const results = [
    { workspaces: [], truncated: false },
    { workspaces: [row({ projectId: null })], truncated: false },
    { workspaces: [row(), row()], truncated: false },
    { workspaces: [row()], truncated: true },
    { workspaces: [row({ kind: 'folder' })], truncated: false }
  ]
  for (const result of results) {
    const worker = await start(policy(), { 'workspace.list': result })
    try {
      const focusReads = worker.host.callsOf('workspace.readContext').length
      assert.equal((await worker.hooks.fire('agent.launch.before', launch())).kind, 'deny')
      assert.deepEqual((await worker.request('iam.status')).latest, { effect: 'deny', reason: 'project-unknown' })
      assert.equal(worker.host.callsOf('workspace.readContext').length, focusReads)
    } finally { await worker.deactivate() }
  }
})

test('ordinary legacy worktree IDs resolve through the exact opaque repo ID and consistent host', async () => {
  const worker = await start(policy())
  try {
    // The suffix is deliberately different from every returned path: paths do not select a project.
    const event = launch({ workspaceId: `${PROJECT}::/fixture/other-suffix` })
    assert.deepEqual(await worker.hooks.fire('agent.launch.before', event), { kind: 'continue', event })
    assert.equal(worker.host.callsOf('project.list').length, 1)
    assert.deepEqual((await worker.request('iam.status')).latest, { effect: 'allow', reason: 'account-unrestricted' })
    assert.deepEqual(worker.refusals, [])
  } finally { await worker.deactivate() }
})

test('legacy mapping refuses cross-host ambiguity, truncation, missing or inconsistent rows', async () => {
  const cases: Record<string, unknown>[] = [
    { 'project.list': { projects: [project(), project({ hostId: 'ssh:fixture' })], truncated: false } },
    { 'project.list': { projects: [project(), project()], truncated: false } },
    { 'project.list': { projects: [project()], truncated: true } },
    { 'project.list': { projects: [], truncated: false } },
    { 'project.list': { projects: [project({ kind: 'folder' })], truncated: false } },
    { 'project.list': { projects: [project({ hostId: null })], truncated: false } },
    { 'project.list': { projects: [project({ hostId: 'unknown-host' })], truncated: false } },
    { 'workspace.list': { workspaces: [row(), row({ id: 'identity:remote-fixture', hostId: 'ssh:fixture' })], truncated: false } },
    { 'workspace.list': { workspaces: [row(), row()], truncated: false } },
    { 'workspace.list': { workspaces: [row(), row({ projectId: 'repo-fixture-other' })], truncated: false } },
    { 'workspace.list': { workspaces: [row({ kind: 'folder' })], truncated: false } },
    { 'workspace.list': { workspaces: [row({ hostId: null })], truncated: false } },
    { 'workspace.list': { workspaces: [], truncated: false } },
    { 'workspace.list': { workspaces: [row()], truncated: true } }
  ]
  for (const results of cases) {
    const worker = await start(policy(), results)
    try {
      assert.equal((await worker.hooks.fire('agent.launch.before', launch({ workspaceId: `${PROJECT}::/fixture` }))).kind, 'deny')
      assert.deepEqual((await worker.request('iam.status')).latest, { effect: 'deny', reason: 'project-unknown' })
    } finally { await worker.deactivate() }
  }
})

test('legacy mapping is unavailable for folders and noncanonical or missing prefixes', async () => {
  for (const event of [
    launch({ workspaceId: `${PROJECT}::/fixture`, workspaceKind: 'folder' }),
    launch({ workspaceId: `${PROJECT}::` }),
    launch({ workspaceId: '::/fixture' }),
    launch({ workspaceId: `ssh:fixture|${PROJECT}::/fixture` }),
    launch({ workspaceId: 'unknown-workspace' }),
    launch({ workspaceId: null, workspaceKind: null })
  ]) {
    const worker = await start(policy())
    try {
      assert.equal((await worker.hooks.fire('agent.launch.before', event)).kind, 'deny')
      assert.equal(worker.host.callsOf('project.list').length, 0)
    } finally { await worker.deactivate() }
  }
})

test('registered local folder projects corroborate the exact raw worktree launch key', async () => {
  const path = '/fixture/registered-folder'
  const workspaceId = `${PROJECT}::${path}`
  const results = {
    'workspace.list': { workspaces: [row({ id: workspaceId, kind: 'folder', path })], truncated: false },
    'project.list': { projects: [project({ kind: 'folder', path })], truncated: false }
  }
  for (const [value, agent, kind, effect, reason] of [
    [policy(), 'codex', 'continue', 'allow', 'account-unrestricted'],
    [policy(), 'claude', 'deny', 'deny', 'provider-denied'],
    [policy('audit', [{ accountId: 'fixture-account' }]), 'codex', 'continue', 'would-deny', 'identity-unverified']
  ] as const) {
    const worker = await start(value, results)
    try {
      assert.equal((await worker.hooks.fire('agent.launch.before', launch({ agent, workspaceId, workspaceKind: 'worktree' }))).kind, kind)
      assert.deepEqual((await worker.request('iam.status')).latest, { effect, reason })
      assert.equal(worker.host.callsOf('project.list').length, 1)
      assert.deepEqual(worker.refusals, [])
    } finally { await worker.deactivate() }
  }
})

test('registered folder launch exception refuses stale, missing, remote, duplicate and truncated corroboration', async () => {
  const path = '/fixture/registered-folder'
  const workspaceId = `${PROJECT}::${path}`
  const folderRow = row({ id: workspaceId, kind: 'folder', path })
  const folderProject = project({ kind: 'folder', path })
  const cases: Record<string, unknown>[] = [
    { 'project.list': { projects: [], truncated: false } },
    { 'project.list': { projects: [project({ kind: 'folder', path: '/fixture/stale-folder' })], truncated: false } },
    { 'project.list': { projects: [project({ kind: 'folder', path: '' })], truncated: false } },
    { 'project.list': { projects: [folderProject], truncated: true } },
    { 'project.list': { projects: [project({ kind: 'git', path })], truncated: false } },
    { 'project.list': { projects: [project({ kind: 'folder', path, hostId: 'ssh:fixture' })], truncated: false } },
    { 'project.list': { projects: [folderProject, project({ kind: 'folder', path, hostId: 'ssh:fixture' })], truncated: false } },
    { 'project.list': { projects: [folderProject, folderProject], truncated: false } },
    { 'workspace.list': { workspaces: [row({ id: workspaceId, kind: 'folder', path, hostId: 'ssh:fixture' })], truncated: false } },
    { 'workspace.list': { workspaces: [folderRow], truncated: true } },
    { 'workspace.list': { workspaces: [row({ id: workspaceId, kind: 'folder', path: '/fixture/stale-folder' })], truncated: false } }
  ]
  for (const result of cases) {
    const worker = await start(policy(), {
      'workspace.list': { workspaces: [folderRow], truncated: false },
      'project.list': { projects: [folderProject], truncated: false }, ...result
    })
    try {
      assert.equal((await worker.hooks.fire('agent.launch.before', launch({ workspaceId, workspaceKind: 'worktree' }))).kind, 'deny')
      assert.deepEqual((await worker.request('iam.status')).latest, { effect: 'deny', reason: 'project-unknown' })
    } finally { await worker.deactivate() }
  }
  // A mandatory field missing from the host response is rejected by Orca's stand-in
  // before the adapter sees it. That infrastructure failure must also deny safely.
  const malformed = await start(policy(), {
    'workspace.list': { workspaces: [folderRow], truncated: false },
    'project.list': { projects: [project({ kind: 'folder', path: undefined })], truncated: false }
  })
  try {
    assert.equal((await malformed.hooks.fire('agent.launch.before', launch({ workspaceId, workspaceKind: 'worktree' }))).kind, 'deny')
    assert.deepEqual((await malformed.request('iam.status')).latest, { effect: 'deny', reason: 'scope-unavailable' })
  } finally { await malformed.deactivate() }
})

test('a deliberate current-project lookup returns only its ID and safe diagnostic', async () => {
  const worker = await start(policy(), {
    'workspace.readContext': { workspaceId: WORKSPACE, branch: 'fixture', displayName: 'Fixture workspace', terminals: [] }
  })
  try {
    const focusReads = worker.host.callsOf('workspace.readContext').length
    assert.deepEqual(await worker.request('iam.current-project'), { projectId: PROJECT, diagnostic: 'ready' })
    assert.equal(worker.host.callsOf('workspace.readContext').length, focusReads + 1)
    assert.deepEqual(worker.refusals, [])
  } finally { await worker.deactivate() }
})

test('a policy changed during scope lookup is re-read before allowing the launch', async () => {
  const tightened = { version: 1, mode: 'enforce', projects: [{ projectId: PROJECT, providers: [] }] }
  const host = mockHost({
    settings: { policy: JSON.stringify(policy()) },
    results: {
      'workspace.list': () => {
        host.respond('settings.get', { settings: { policy: JSON.stringify(tightened) } })
        return { workspaces: [row()], truncated: false }
      }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    assert.equal((await worker.hooks.fire('agent.launch.before', launch())).kind, 'deny')
    const status = await worker.request('iam.status')
    assert.equal(status.mode, 'enforce')
    assert.deepEqual(status.latest, { effect: 'deny', reason: 'provider-denied' })
  } finally { await worker.deactivate() }
})

test('an unavailable current-project lookup returns a safe diagnostic', async () => {
  const worker = await start(policy(), { 'workspace.readContext': hostError('unavailable', 'fixture-private-host-detail') })
  try {
    assert.deepEqual(await worker.request('iam.current-project'), { projectId: null, diagnostic: 'unavailable' })
  } finally { await worker.deactivate() }
})
