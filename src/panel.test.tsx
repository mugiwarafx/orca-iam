import { afterEach, assert, hostError, mockHost as mockHostBase, mount as mountBase, test, type TestPanel, type MockHostOptions, type MountOptions } from 'orca/testing'
import type { IamStatus, SelectionCheck } from './protocol'
import * as panelModule from './panel'
import { emptyAgents, nineAgents } from './panel.fixtures.ts'

const mockHost = (options: MockHostOptions = {}) => mockHostBase({ ...options,
  requests: { 'iam.agents.list': emptyAgents, ...options.requests } })
async function mount(target: typeof panelModule, options?: MountOptions): Promise<TestPanel> {
  const result = await mountBase(target, options)
  await result.toggle({ label: 'Policy and account checks' })
  return result
}

let panel: TestPanel | undefined
afterEach(() => panel?.unmount())

const audit: IamStatus = { mode: 'audit', projectRules: 0, configuration: 'valid', latest: null }
const selection: SelectionCheck = {
  state: 'checked', projectId: 'repo-fixture-a', provider: 'claude',
  selection: {
    provider: 'claude', kind: 'managed', accountId: 'fixture-managed-account',
    email: 'fixture-member@example.invalid', reason: 'managed-selection'
  },
  comparison: { outcome: 'match', reason: 'account-allowed' }
}

for (const [theme, asset] of [
  ['light', 'assets/brand/iam-icona-blanc.png'],
  ['dark', 'assets/brand/iam-icona-negre.png']
] as const) {
  test(`uses the accessible static brand mark in the ${theme} theme`, async () => {
    panel = await mount(panelModule, {
      theme, host: mockHost({ requests: { 'iam.status': audit } })
    })
    const mark = panel.find({ type: 'Image' })
    assert.equal(mark?.props.src, asset)
    assert.equal(mark?.props.alt, 'Identity and Access Management for Orca')
    assert.equal(mark?.props.fit, 'contain')
    assert.ok(panel.find({ type: 'Heading', text: 'IAM' }))
    assert.ok(panel.find({ type: 'Badge', text: 'AUDIT' }))
    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
    assert.deepEqual(panel.refusals, [])
  })
}

test('shows audit mode, empty policy and coverage without reading focus on load', async () => {
  const host = mockHost({ requests: { 'iam.status': audit } })
  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ type: 'Badge', text: 'AUDIT' }))
  assert.ok(panel.find({ text: /No project rules/ }))
  assert.ok(panel.find({ text: /Native chats, resumes, restores and manual shell launches/ }))
  assert.equal(host.calls.filter(({ method }) => method === 'workspace.readContext').length, 0)
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})

test('shows enforce mode and safe latest decision from the worker', async () => {
  panel = await mount(panelModule, { host: mockHost({ requests: { 'iam.status': audit } }) })
  await panel.post('iam.status.changed', {
    mode: 'enforce', projectRules: 1, configuration: 'valid',
    latest: { effect: 'deny', reason: 'identity-unverified' }
  })
  assert.ok(panel.find({ type: 'Badge', text: 'ENFORCE' }))
  assert.ok(panel.find({ text: /Policy denials block covered launches/ }))
  assert.ok(panel.find({ text: /identity-unverified/ }))
  assert.deepEqual(panel.errors, [])
})

test('looks up a project ID only on an explicit press', async () => {
  const host = mockHost({ requests: {
    'iam.status': audit,
    'iam.current-project': { projectId: 'repo-fixture-a', diagnostic: 'ready' }
  } })
  panel = await mount(panelModule, { host })
  assert.equal(host.callsOf('plugin.request').some((params) => JSON.stringify(params).includes('iam.current-project')), false)
  await panel.press({ text: 'Show current project ID' })
  assert.equal(panel.valueOf({ label: 'Project ID from the focused workspace' }), 'repo-fixture-a')
  assert.ok(panel.find({ text: /lookup snapshot/ }))
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.refusals, [])
})

test('keeps a failed lookup and status response generic', async () => {
  panel = await mount(panelModule, { host: mockHost({ requests: {
    'iam.status': () => { throw hostError('unavailable', 'fixture-private-host-detail') },
    'iam.current-project': () => { throw hostError('unavailable', 'fixture-private-host-detail') }
  } }) })
  assert.ok(panel.find({ text: /Status unavailable/ }))
  await panel.press({ text: 'Show current project ID' })
  assert.ok(panel.find({ text: /Project lookup is unavailable/ }))
  assert.equal(JSON.stringify(panel.tree()).includes('fixture-private-host-detail'), false)
  assert.deepEqual(panel.errors, [])
})

test('selected-account lookup is explicit, hides selectors until reveal, and clears them', async () => {
  let reads = 0
  const host = mockHost({ requests: {
    'iam.status': audit,
    'iam.selection.check': () => { reads += 1; return selection }
  } })
  panel = await mount(panelModule, { host })
  assert.equal(reads, 0)
  assert.ok(panel.find({ text: /may refresh saved account metadata/ }))
  await panel.press({ text: 'Check selected account' })
  assert.equal(reads, 1)
  assert.ok(panel.find({ text: /selected account matches this policy snapshot/ }))
  assert.equal(JSON.stringify(panel.tree()).includes('fixture-member@example.invalid'), false)
  assert.equal(JSON.stringify(panel.tree()).includes('fixture-managed-account'), false)
  await panel.toggle({ label: 'Show account selectors' })
  assert.equal(panel.valueOf({ label: 'Observed email' }), 'fixture-member@example.invalid')
  assert.equal(panel.valueOf({ label: 'Managed account ID' }), 'fixture-managed-account')
  await panel.press({ text: 'Clear result' })
  assert.equal(JSON.stringify(panel.tree()).includes('fixture-member@example.invalid'), false)
  assert.equal(JSON.stringify(panel.tree()).includes('fixture-managed-account'), false)
  assert.equal(reads, 1)
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})

test('provider, focus and policy invalidations clear displayed selector snapshots without querying again', async () => {
  let reads = 0
  panel = await mount(panelModule, { host: mockHost({ requests: {
    'iam.status': audit,
    'iam.selection.check': () => { reads += 1; return selection }
  } }) })
  await panel.press({ text: 'Check selected account' })
  await panel.toggle({ label: 'Show account selectors' })
  await panel.select({ label: 'Account provider' }, 'codex')
  assert.equal(JSON.stringify(panel.tree()).includes('fixture-member@example.invalid'), false)
  assert.equal(reads, 1)
  await panel.select({ label: 'Account provider' }, 'claude')
  await panel.press({ text: 'Check selected account' })
  await panel.toggle({ label: 'Show account selectors' })
  await panel.emit('workspace.changed', { context: null })
  assert.equal(JSON.stringify(panel.tree()).includes('fixture-member@example.invalid'), false)
  await panel.press({ text: 'Check selected account' })
  await panel.toggle({ label: 'Show account selectors' })
  await panel.post('iam.selection.invalidated', {})
  assert.equal(JSON.stringify(panel.tree()).includes('fixture-member@example.invalid'), false)
  assert.equal(reads, 3)
  assert.deepEqual(panel.errors, [])
})

test('a late private response cannot restore selectors after the provider changes', async () => {
  let release!: (result: SelectionCheck) => void
  let entered!: () => void
  const ready = new Promise<void>((resolve) => { entered = resolve })
  panel = await mount(panelModule, { host: mockHost({ requests: {
    'iam.status': audit,
    'iam.selection.check': () => {
      entered()
      return new Promise((resolve) => { release = resolve })
    }
  } }) })
  const pending = panel.press({ text: 'Check selected account' })
  await ready
  const changed = panel.select({ label: 'Account provider' }, 'codex')
  release(selection)
  await Promise.all([pending, changed])
  assert.equal(panel.find({ text: /Selection snapshot/ }), null)
  assert.equal(JSON.stringify(panel.tree()).includes('fixture-member@example.invalid'), false)
  assert.equal(panel.valueOf({ label: 'Account provider' }), 'codex')
  assert.deepEqual(panel.errors, [])
})

test('unknown selection details stay distinct from an unrestricted policy comparison', async () => {
  panel = await mount(panelModule, { host: mockHost({ requests: {
    'iam.status': audit,
    'iam.selection.check': {
      state: 'checked', projectId: 'repo-fixture-a', provider: 'claude',
      selection: { provider: 'claude', kind: 'unknown', accountId: null, email: null, reason: 'sign-in-required' },
      comparison: { outcome: 'unrestricted', reason: 'no-rules' }
    }
  } }) })
  await panel.press({ text: 'Check selected account' })
  assert.ok(panel.find({ text: /could not be resolved/ }))
  assert.ok(panel.find({ text: /Selection detail sign-in-required/ }))
  assert.ok(panel.find({ text: /Policy comparison no-rules/ }))
  assert.equal(panel.find({ label: 'Show account selectors' }), null)
  assert.deepEqual(panel.errors, [])
})

test('compact project list shows names, visible mismatch text, vendor marks and details-only IDs', async () => {
  panel = await mountBase(panelModule, { host: mockHost({ requests: { 'iam.status': audit, 'iam.agents.list': nineAgents() } }) })
  assert.ok(panel.find({ type: 'Heading', text: '9 agents' }))
  assert.ok(panel.find({ text: 'Review project notes' }))
  assert.equal(panel.find({ type: 'Text', text: 'Policy mismatch' })?.props.tone, 'danger')
  assert.equal(panel.find({ type: 'KeyValue', text: /fixture-session-1/ }), null)
  assert.equal(panel.findAll({ type: 'Image' }).length, 10)
  await panel.toggle({ label: 'Agent details' })
  assert.ok(panel.find({ type: 'KeyValue', text: /fixture-session-1/ }))
  assert.ok(panel.find({ text: 'Email: other@example.invalid' }))
  assert.ok(panel.find({ text: 'Evidence: System profile now' }))
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
})

test('system-profile mismatch has a distinct yellow label and an observation-only explanation', async () => {
  const inventory = nineAgents()
  inventory.observations = { ...inventory.observations,
    'agent-9': { outcome: 'unknown', reason: 'system-profile-now-mismatch' } }
  panel = await mountBase(panelModule, { host: mockHost({ requests: { 'iam.status': audit, 'iam.agents.list': inventory } }) })
  const warning = panel.find({ type: 'Text', text: 'System profile differs' })
  assert.equal(warning?.props.tone, 'warning')
  assert.equal(panel.findAll({ type: 'Text', text: 'Policy mismatch' }).length, 1)
  await panel.toggle({ label: 'Agent details' })
  assert.ok(panel.find({ type: 'Text', text: /today's local profile, not the launch account or live authentication/ }))
  assert.ok(panel.find({ type: 'KeyValue', text: /system-profile-now-mismatch/ }))
  assert.equal(inventory.observations['agent-9']?.outcome, 'unknown')
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
})

test('unlinked status count appears only once inside details and is omitted when absent', async () => {
  const inventory = nineAgents()
  inventory.snapshot = { ...inventory.snapshot, unlinkedStatuses: 2 }
  panel = await mountBase(panelModule, { host: mockHost({ requests: { 'iam.status': audit, 'iam.agents.list': inventory } }) })
  assert.equal(panel.find({ type: 'Text', text: /unlinked agent statuses/ }), null)
  await panel.toggle({ label: 'Agent details' })
  assert.equal(panel.findAll({ type: 'Text', text: '2 unlinked agent statuses are outside the terminal list.' }).length, 1)
  assert.deepEqual(panel.errors, [])
  panel.unmount()
  panel = await mountBase(panelModule, { host: mockHost({ requests: { 'iam.status': audit, 'iam.agents.list': nineAgents() } }) })
  await panel.toggle({ label: 'Agent details' })
  assert.equal(panel.find({ type: 'Text', text: /unlinked agent statuses/ }), null)
  panel.unmount()
  panel = await mountBase(panelModule, { host: mockHost({ requests: {
    'iam.status': audit, 'iam.agents.list': { ...inventory, snapshot: { ...inventory.snapshot, rows: [] } }
  } }) })
  assert.ok(panel.find({ text: /No open agents found/ }))
  await panel.toggle({ label: 'Agent details' })
  assert.ok(panel.find({ type: 'Text', text: '2 unlinked agent statuses are outside the terminal list.' }))
})

test('account watching requires an explicit scoped click and clears when hidden', async () => {
  const calls: { detectAccounts: boolean; expectedProjectId?: string }[] = []
  const detected = nineAgents()
  const baseline = { ...detected, detection: 'not-requested' as const, observations: {}, snapshot: { ...detected.snapshot,
    rows: detected.snapshot.rows.map((row) => ({ ...row, account: { state: 'unavailable' as const, email: null, evidence: null }, details: { ...row.details, accountId: null } })) } }
  panel = await mountBase(panelModule, { host: mockHost({ requests: {
    'iam.status': audit,
    'iam.agents.list': (input) => { calls.push(input); return input.detectAccounts ? detected : baseline }
  } }) })
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.detectAccounts, false)
  assert.equal(panel.find({ text: /developer@example.invalid/ }), null)
  assert.ok(panel.find({ text: 'Claude · Not checked' }))
  await panel.press({ text: 'Detect accounts' })
  assert.deepEqual(calls.at(-1), { detectAccounts: true, expectedProjectId: 'repo-fixture-project' })
  assert.ok(panel.find({ text: 'Stop detection' }))
  await panel.setVisible(false)
  assert.equal(panel.find({ text: /developer@example.invalid/ }), null)
  const reads = calls.length
  await panel.post('iam.agents.changed', {})
  assert.equal(calls.length, reads)
  await panel.setVisible(true)
  assert.equal(calls.at(-1)?.detectAccounts, false)
  assert.equal(calls.filter((call) => call.detectAccounts).length, 1)
  assert.equal(panel.find({ text: 'Stop detection' }), null)
  assert.deepEqual(panel.errors, [])
})

test('a failed inventory refresh removes prior observed emails and disarms detection', async () => {
  let fail = false
  panel = await mountBase(panelModule, { host: mockHost({ requests: {
    'iam.status': audit,
    'iam.agents.list': () => { if (fail) throw hostError('unavailable', 'fixture-private-detail'); return nineAgents() }
  } }) })
  await panel.press({ text: 'Detect accounts' })
  fail = true
  await panel.press({ text: 'Refresh agents' })
  assert.equal(panel.find({ text: /developer@example.invalid/ }), null)
  assert.ok(panel.find({ text: /Agent list unavailable/ }))
  assert.equal(JSON.stringify(panel.tree()).includes('fixture-private-detail'), false)
  assert.equal(panel.find({ text: 'Stop detection' }), null)
})

test('scoped setup validates before an explicit save and never auto-saves edits', async () => {
  let saves = 0
  const editor = { state: 'ready' as const, projectName: 'Example project', mode: 'audit' as const,
    configured: false, providersJson: '[{"provider":"claude","accounts":"any"}]', version: 'fixture-version' }
  panel = await mountBase(panelModule, { host: mockHost({ requests: {
    'iam.status': audit,
    'iam.policy.read': editor,
    'iam.policy.validate': { state: 'valid', validationToken: 'fixture-validation' },
    'iam.policy.save': () => { saves += 1; return { state: 'saved' } }
  } }) })
  await panel.press({ text: 'Set up policies' })
  assert.ok(panel.find({ text: 'Example project' }))
  assert.equal(panel.find({ text: 'Save project policy' })?.disabled, true)
  await panel.type({ label: 'Project providers JSON' }, '[{"provider":"codex","accounts":"any"}]', { replace: true })
  assert.equal(saves, 0)
  await panel.press({ text: 'Validate project policy' })
  assert.equal(panel.find({ text: 'Save project policy' })?.disabled, false)
  await panel.type({ label: 'Project providers JSON' }, '[]', { replace: true })
  assert.equal(panel.find({ text: 'Save project policy' })?.disabled, true)
  await panel.press({ text: 'Validate project policy' })
  await panel.press({ text: 'Save project policy' })
  assert.equal(saves, 1)
  assert.ok(panel.find({ text: /Global mode is unchanged/ }))
  await panel.emit('workspace.changed', { context: null })
  assert.equal(panel.find({ label: 'Project providers JSON' }), null)
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.refusals, [])
})
