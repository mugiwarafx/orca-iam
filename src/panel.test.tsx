import { readFileSync } from 'node:fs'
import { mock } from 'node:test'
import { afterEach, assert, hostError, mockHost as mockHostBase, mount as mountBase, test, type TestPanel, type MockHostOptions, type MountOptions } from 'orca/testing'
import type { AgentInventoryReply, IamStatus, SelectionCheck } from './protocol'
import * as panelModule from './panel'
import { emptyAgents, nativeConflict, nineAgents } from './panel.fixtures.ts'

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

test('a conflicting Claude profile warns alongside healthy rows and never suggests a login for the affected terminal', async () => {
  const data = nineAgents()
  const rows = data.snapshot.rows.slice(0, 2).map((row, index) => index === 0 ? {
    ...row, account: { state: 'profile-conflict' as const, email: null, evidence: null },
    details: { ...row.details, accountId: null }
  } : row)
  const result = { ...data, snapshot: { ...data.snapshot, rows }, observations: {} }
  panel = await mountBase(panelModule, { host: mockHost({ requests: {
    'iam.status': audit, 'iam.agents.list': result
  } }) })
  assert.equal(panel.find({ type: 'Text', text: 'Claude sign-in mismatch' })?.props.tone, 'warning')
  assert.ok(panel.find({ text: /developer@example.invalid · Session profile/ }))
  assert.equal(panel.find({ text: 'Policy mismatch' }), null)
  await panel.toggle({ label: 'Agent details' })
  assert.ok(panel.find({ text: /Saved profile and login differ/ }))
  assert.deepEqual(panel.errors, [])
})

test('a checked but unavailable account stays amber even in an unrestricted project', async () => {
  const data = nineAgents()
  const missing = data.snapshot.rows[7]!
  const result = { ...data, snapshot: { ...data.snapshot, rows: [missing] },
    observations: { [missing.key]: { outcome: 'unrestricted' as const, reason: 'no-rules' as const } } }
  panel = await mountBase(panelModule, { host: mockHost({ requests: {
    'iam.status': audit, 'iam.agents.list': result
  } }) })
  assert.equal(panel.find({ type: 'Text', text: 'Account unavailable' })?.props.tone, 'warning')
  assert.equal(panel.find({ text: 'Policy mismatch' }), null)
  assert.deepEqual(panel.errors, [])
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
  assert.equal(panel.find({ type: 'Text', text: 'Claude · Not checked' })?.props.tone, 'neutral')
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

const advance = async (ms: number) => {
  mock.timers.tick(ms)
  await panel!.settled()
}

test('a native conflict is amber by default and only a click reveals both addresses for 15 seconds', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  try {
    const data = nativeConflict()
    const revealedConflict = { key: 'agent-1', savedEmail: 'saved@example.invalid', loginEmail: 'signin@example.invalid' }
    const reveals: unknown[] = []
    panel = await mountBase(panelModule, { host: mockHost({ settings: { autoDetectAccounts: true }, requests: {
      'iam.status': audit,
      'iam.agents.list': (input) => {
        if (!input.revealConflict) return data
        reveals.push(input)
        return { ...data, revealedConflict }
      }
    } }) })
    const hidden = () => assert.equal(JSON.stringify(panel!.tree()).includes('@example.invalid'), false)
    assert.ok(panel.find({ type: 'Heading', text: '1 agent' }))
    assert.equal(panel.find({ type: 'Text', text: 'Claude sign-in mismatch' })?.props.tone, 'warning')
    hidden()
    await advance(5000)
    assert.equal(reveals.length, 0)
    await panel.press({ text: 'Show emails' })
    assert.deepEqual(reveals, [{ detectAccounts: true, expectedProjectId: 'repo-fixture-project',
      revealConflict: { sessionId: 'fixture-session-1', tabId: 'fixture-native-tab', terminalId: null } }])
    for (const text of ['Saved profile', 'Sign-in reported by Orca', revealedConflict.savedEmail, revealedConflict.loginEmail]) {
      assert.ok(panel.find({ text }))
    }
    await advance(5000)
    await advance(5000)
    await advance(4999)
    assert.ok(panel.find({ text: 'Hide emails' }))
    assert.equal(reveals.length, 1)
    await advance(1)
    hidden()
    await panel.press({ text: 'Show emails' })
    await panel.press({ text: 'Hide emails' })
    hidden()
    await panel.press({ text: 'Show emails' })
    await panel.setVisible(false)
    hidden()
    await panel.setVisible(true)
    hidden()
    await panel.press({ text: 'Show emails' })
    await panel.post('iam.agents.invalidated', { scope: 'workspace' })
    hidden()
    assert.deepEqual(panel.errors, [])
  } finally { mock.timers.reset() }
})

test('a delayed private reply cannot reveal a pair after the panel closes', async () => {
  const data = nativeConflict()
  let finish!: (reply: AgentInventoryReply) => void
  let requested!: () => void
  const pending = new Promise<AgentInventoryReply>(resolve => { finish = resolve })
  const started = new Promise<void>(resolve => { requested = resolve })
  panel = await mountBase(panelModule, { host: mockHost({ settings: { autoDetectAccounts: true }, requests: {
    'iam.status': audit,
    'iam.agents.list': input => {
      if (!input.revealConflict) return data
      requested()
      return pending
    }
  } }) })
  const click = panel.press({ text: 'Show emails' })
  await started
  const hiding = panel.setVisible(false)
  await Promise.resolve()
  finish({ ...data, revealedConflict: { key: 'agent-1', savedEmail: 'saved@example.invalid', loginEmail: 'other@example.invalid' } })
  await Promise.all([click, hiding])
  assert.equal(JSON.stringify(panel.tree()).includes('@example.invalid'), false)
  await panel.setVisible(true)
  assert.equal(JSON.stringify(panel.tree()).includes('@example.invalid'), false)
  assert.ok(panel.find({ text: 'Show emails' }))
  assert.deepEqual(panel.errors, [])
})

test('a signed-out native profile warns without presenting a saved address or an email control', async () => {
  const data = nativeConflict()
  const first = data.snapshot.rows[0]!
  data.snapshot = { ...data.snapshot, rows: [{ ...first, account: { state: 'sign-in-required', email: null, evidence: null } }] }
  data.observations = { [first.key]: { outcome: 'unrestricted', reason: 'no-rules' } }
  panel = await mountBase(panelModule, { host: mockHost({ settings: { autoDetectAccounts: true }, requests: {
    'iam.status': audit, 'iam.agents.list': data
  } }) })
  assert.equal(panel.find({ type: 'Text', text: 'Claude sign-in required' })?.props.tone, 'warning')
  assert.equal(panel.find({ text: 'Show emails' }), null)
  assert.equal(panel.find({ text: 'Policy mismatch' }), null)
  assert.deepEqual(panel.errors, [])
})

test('a stale or unrelated pair never appears on a reused agent row', async () => {
  const data = nativeConflict()
  let replaced = false
  panel = await mountBase(panelModule, { host: mockHost({ settings: { autoDetectAccounts: true }, requests: {
    'iam.status': audit,
    'iam.agents.list': (input) => {
      if (!input.revealConflict) return data
      const first = data.snapshot.rows[0]!
      const snapshot = replaced ? { ...data.snapshot, rows: [{ ...first, details: { ...first.details, sessionId: 'new-session' } }] } : data.snapshot
      return { ...data, snapshot, revealedConflict: {
        key: replaced ? first.key : 'agent-2', savedEmail: 'other@example.invalid', loginEmail: 'hidden@example.invalid'
      } }
    }
  } }) })
  await panel.press({ text: 'Show emails' })
  assert.ok(panel.find({ text: /Could not verify both emails/ }))
  assert.equal(JSON.stringify(panel.tree()).includes('@example.invalid'), false)
  replaced = true
  await panel.press({ text: 'Show emails' })
  assert.equal(panel.find({ text: 'Hide emails' }), null)
  assert.equal(JSON.stringify(panel.tree()).includes('@example.invalid'), false)
  assert.deepEqual(panel.errors, [])
})

test('visible polling catches silent title changes, checks only opted-in accounts and stops on hide', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  try {
    const calls: Array<{ detectAccounts: boolean; expectedProjectId?: string }> = []
    const source = nineAgents()
    panel = await mountBase(panelModule, { host: mockHost({ requests: {
      'iam.status': audit,
      'iam.agents.list': (input) => {
        calls.push(input)
        return { ...source, snapshot: { ...source.snapshot, rows: source.snapshot.rows.map((row, i) => ({
          ...row, title: i === 0 ? 'Revision ' + calls.length : row.title
        })) } }
      }
    } }) })
    assert.equal(calls.length, 1)
    await advance(4999)
    assert.equal(calls.length, 1)
    await advance(1)
    assert.deepEqual(calls.at(-1), { detectAccounts: false })
    assert.ok(panel.find({ text: 'Revision 2' }))
    await panel.press({ text: 'Detect accounts' })
    await advance(5000)
    assert.equal(calls.length, 4)
    assert.deepEqual(calls.at(-1), { detectAccounts: true, expectedProjectId: 'repo-fixture-project' })
    await panel.press({ text: 'Stop detection' })
    await advance(5000)
    assert.equal(calls.length, 6)
    assert.deepEqual(calls.at(-1), { detectAccounts: false })
    await panel.setVisible(false)
    await advance(15000)
    assert.equal(calls.length, 6)
    await panel.setVisible(true)
    assert.equal(calls.length, 7)
    await panel.unmount()
    panel = undefined
    mock.timers.tick(15000)
    assert.equal(calls.length, 7)
  } finally { mock.timers.reset() }
})

test('status bursts and terminal events advance the poll once without resetting the page', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  try {
    let calls = 0
    const source = nineAgents()
    const list = Array.from({ length: 21 }, (_, i) => ({ ...source.snapshot.rows[0]!, key: 'row-' + i, title: 'Tab ' + i }))
    panel = await mountBase(panelModule, { host: mockHost({ requests: {
      'iam.status': audit, 'iam.agents.list': () => {
        calls++
        return { ...source, snapshot: { ...source.snapshot, rows: list.slice(0, calls < 3 ? 21 : 7) } }
      }
    } }) })
    await panel.press({ text: 'Next agents' })
    await advance(3000)
    for (let i = 0; i < 15; i++) await panel.post('iam.agents.changed', {})
    await advance(349)
    assert.equal(calls, 1)
    await advance(1)
    assert.equal(calls, 2)
    assert.ok(panel.find({ text: 'Tab 20' }))
    await advance(1650)
    assert.equal(calls, 2)
    await panel.emit('workspace.changed', { context: { workspaceId: 'work-a', branch: '', displayName: 'A', terminals: [] } })
    await advance(350)
    assert.equal(calls, 3)
    assert.ok(panel.find({ text: '7 agents' }))
    await advance(2000)
    await panel.emit('workspace.changed', { context: { workspaceId: 'work-a', branch: '', displayName: 'A', terminals: [{ id: 'new-terminal' }] } })
    assert.ok(panel.find({ text: '7 agents' }))
    await advance(350)
    assert.equal(calls, 4)
  } finally { mock.timers.reset() }
})

test('the version matches release metadata and reveals local update instructions without external calls', async () => {
  const metadata = (filename: string) => JSON.parse(readFileSync(new URL('../' + filename, import.meta.url), 'utf8'))
  const { version, id } = metadata('orca-plugin.json')
  assert.equal(metadata('package.json').version, version)
  assert.equal(metadata('package-lock.json').packages[''].version, version)
  const host = mockHost({ requests: { 'iam.status': audit } })
  panel = await mountBase(panelModule, { host })
  const command = { text: 'orca plugin update mugiwarafx.' + id }
  const before = host.calls.length
  assert.equal(panel.find(command), null)
  await panel.press({ text: 'v' + version })
  assert.ok(panel.find(command))
  await panel.press({ text: 'Close update tips' })
  assert.equal(panel.find(command), null)
  assert.equal(host.calls.length, before)
  assert.deepEqual(panel.errors, [])
})

test('a changed project clears email observations before retrying without detection', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  try {
    const calls: Array<{ detectAccounts: boolean; expectedProjectId?: string }> = []
    let moved = false
    const source = nineAgents()
    panel = await mountBase(panelModule, { host: mockHost({ requests: {
      'iam.status': audit, 'iam.agents.list': (input) => {
        calls.push(input)
        if (moved) return input.detectAccounts ? { ...emptyAgents, error: 'stale' as const } : emptyAgents
        return source
      }
    } }) })
    await panel.press({ text: 'Detect accounts' })
    assert.ok(panel.find({ text: /developer@example.invalid/ }))
    moved = true
    await panel.emit('workspace.changed', { context: { workspaceId: 'work-b', branch: '', displayName: 'B', terminals: [] } })
    assert.equal(panel.find({ text: /developer@example.invalid/ }), null)
    await advance(2000)
    assert.deepEqual(calls.at(-1), { detectAccounts: true, expectedProjectId: 'repo-fixture-project' })
    assert.equal(panel.find({ text: 'Stop detection' }), null)
    await advance(2000)
    assert.deepEqual(calls.at(-1), { detectAccounts: false })
    assert.equal(panel.find({ text: /developer@example.invalid/ }), null)
  } finally { mock.timers.reset() }
})

test('a slow automatic scan queues just one follow-up and a hidden panel rejects late results', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  function deferredInventory() {
    type Result = ReturnType<typeof nineAgents>
    let resolve!: (value: Result) => void
    const promise = new Promise<Result>((done) => { resolve = done })
    return { promise, resolve }
  }
  const slow = deferredInventory()
  const late = deferredInventory()
  try {
    let calls = 0
    const inventory = nineAgents()
    panel = await mountBase(panelModule, { host: mockHost({ requests: {
      'iam.status': audit, 'iam.agents.list': () => {
        calls++
        if (calls === 3) return slow.promise
        if (calls === 4) return late.promise
        return inventory
      }
    } }) })
    await panel.press({ text: 'Detect accounts' })
    mock.timers.tick(5000)
    await Promise.resolve()
    assert.equal(calls, 3)
    const events = Array.from({ length: 10 }, () => panel!.post('iam.agents.changed', {}))
    mock.timers.tick(12000)
    assert.equal(calls, 3)
    slow.resolve(inventory)
    await Promise.all(events)
    await advance(349)
    assert.equal(calls, 3)
    mock.timers.tick(1)
    await Promise.resolve()
    assert.equal(calls, 4)
    const hiding = panel.setVisible(false)
    await Promise.resolve()
    late.resolve(inventory)
    await hiding
    await advance(10000)
    assert.equal(calls, 4)
    assert.equal(panel.find({ text: /developer@example.invalid/ }), null)
    assert.deepEqual(panel.errors, [])
  } finally {
    slow.resolve(nineAgents())
    late.resolve(nineAgents())
    mock.timers.reset()
  }
})

test('all-project automation re-discovers local scope on open, switch and resume before reading profiles', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  try {
    const calls: Array<{ detectAccounts: boolean; expectedProjectId?: string }> = []
    let projectId: string | null = 'local-a'
    panel = await mountBase(panelModule, { host: mockHost({
      settings: { autoDetectAccounts: true },
      requests: {
        'iam.status': audit,
        'iam.agents.list': (input) => {
          calls.push(input)
          if (!projectId) return emptyAgents
          const sample = nineAgents()
          return { ...sample, snapshot: { ...sample.snapshot, projectId } }
        }
      }
    }) })
    const basic = { detectAccounts: false }
    const scoped = (expectedProjectId: string) => ({ detectAccounts: true, expectedProjectId })
    assert.deepEqual(calls, [basic, scoped('local-a')])
    assert.equal(panel.valueOf({ label: 'Auto-detect accounts' }), true)
    await advance(5000)
    assert.deepEqual(calls, [basic, scoped('local-a'), scoped('local-a')])
    projectId = 'local-b'
    await panel.emit('workspace.changed', { context: { workspaceId: 'new-focus', branch: '', displayName: 'New project', terminals: [] } })
    assert.equal(panel.find({ text: /developer@example.invalid/ }), null)
    await advance(2000)
    assert.deepEqual(calls.slice(-2), [basic, scoped('local-b')])
    await panel.setVisible(false)
    const before = calls.length
    await advance(10000)
    assert.equal(calls.length, before)
    projectId = 'local-c'
    await panel.setVisible(true)
    assert.deepEqual(calls.slice(before), [basic, scoped('local-c')])
    projectId = null
    await panel.emit('workspace.changed', { context: null })
    await advance(2000)
    await advance(5000)
    assert.deepEqual(calls.slice(-2), [basic, basic])
    assert.equal(panel.find({ text: /developer@example.invalid/ }), null)
    assert.deepEqual(panel.errors, [])
  } finally { mock.timers.reset() }
})

test('the automatic preference can be switched off without revealing previous accounts', async () => {
  const calls: boolean[] = []
  const writes: boolean[] = []
  const host = mockHost({ settings: { autoDetectAccounts: true }, requests: {
    'iam.status': audit,
    'iam.agents.list': ({ detectAccounts }) => {
      calls.push(detectAccounts)
      return detectAccounts ? nineAgents() : { ...emptyAgents, snapshot: { ...nineAgents().snapshot, rows: [] } }
    },
    'iam.auto-detect.set': (enabled) => {
      writes.push(enabled)
      host.respond('settings.get', { settings: { autoDetectAccounts: enabled } })
      return { saved: true }
    }
  } })
  panel = await mountBase(panelModule, { host })
  assert.ok(panel.find({ text: /developer@example.invalid/ }))
  await panel.toggle({ label: 'Auto-detect accounts' })
  assert.deepEqual(writes, [false])
  assert.equal(panel.find({ text: /developer@example.invalid/ }), null)
  assert.ok(panel.find({ text: 'Detect accounts' }))
  assert.deepEqual(calls, [false, true, false])
  await panel.toggle({ label: 'Auto-detect accounts' })
  assert.deepEqual(writes, [false, true])
  assert.deepEqual(calls.slice(-2), [false, true])
  assert.ok(panel.find({ text: /developer@example.invalid/ }))
})

test('provider badges use fixed local art, including Antigravity, and never use an unknown provider as an asset path', async () => {
  const source = nineAgents()
  const providers = ['antigravity', 'gemini', 'cursor', 'opencode2', 'copilot', 'aider', 'droid', 'amp', '../other']
  source.snapshot = { ...source.snapshot, rows: source.snapshot.rows.map((row, index) => ({
    ...row, provider: providers[index]!, providerLabel: index === 0 ? 'Antigravity' : 'Sample',
    account: { state: 'unsupported', evidence: null, email: null }
  })) }
  panel = await mountBase(panelModule, { theme: 'dark', host: mockHost({ requests: {
    'iam.status': audit, 'iam.agents.list': source
  } }) })
  const icons = panel.findAll({ type: 'Image' }).slice(1)
  assert.equal(icons[0]?.props.alt, 'Antigravity')
  assert.equal(panel.find({ type: 'Text', text: 'Antigravity · No account detection' })?.props.tone, 'neutral')
  assert.deepEqual(icons.map(icon => icon.props.src), [
    'antigravity', 'gemini', 'cursor', 'opencode-dark', 'copilot-dark', 'aider-dark', 'droid', 'amp'
  ].map(icon => 'assets/providers/' + icon + '.png'))
  assert.ok(panel.find({ text: '?' }))
  assert.deepEqual(panel.errors, [])
})
