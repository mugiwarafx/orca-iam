// Orca loads TypeScript directly. This worker never reads credentials or changes a launch.
import type { OrcaWorkerApi, PluginHooks } from 'orca/worker'
import { evaluate, parsePolicyJson, type Policy } from './core/policy'
import { compareSelectedIdentity, validateSelectedIdentity, type IdentityProvider } from './core/identity'
import {
  projectOpenAgents, compareAgentObservation, parseConflictTarget, revealConflict,
  OPEN_AGENT_WORKSPACE_LIMIT, type SessionProfileMatch
} from './core/agents'
import type { AccountRoster, ConflictEmails } from './core/identity'
import {
  readLocalSelectedIdentity, readLocalAccountRoster, type IdentityReader, type AccountRosterReader
} from './host/orca-account-cli'
import { readNativeSessionMetadata, type NativeMetadataReader } from './host/native-session-metadata'
import { readClaudeSessionProfiles } from './host/claude-sessions'
import { registerProjectPolicyEditor } from './policy-editor-worker'
import type { AgentInventory, AgentInventoryReply, CurrentProject, IamStatus, SafeDecision, SelectionCheck } from './protocol'

const INVALID_POLICY = 'IAM could not validate the Policy JSON setting. Fix it before launching an agent.'
const UNAVAILABLE_SCOPE = 'IAM could not verify the launch project. Try again after the host is available.'
const POLICY_DENIAL = 'IAM denied this launch under the configured project policy.'

// Keep feedback independent of user-supplied strings, including policy selectors.
const SAFE_REASONS = new Set([
  'no-rules', 'project-unrestricted', 'project-unknown', 'provider-denied',
  'account-unrestricted', 'accounts-denied', 'identity-unverified',
  'identity-invalid', 'account-denied', 'account-allowed', 'input-invalid',
  'configuration-invalid', 'scope-unavailable'
])

type LaunchEvent = PluginHooks['agent.launch.before']['event']

type AgentReaders = {
  readNative: NativeMetadataReader
  readRoster: AccountRosterReader
  readClaudeProfiles: typeof readClaudeSessionProfiles
}

const testReaders: AgentReaders = {
  readNative: async () => ({ state: 'unsupported', reason: 'unsupported-host' }),
  readRoster: async () => ({ state: 'unsupported', reason: 'unsupported-host' }),
  readClaudeProfiles: async () => ({ state: 'unsupported', reason: 'unsupported-runtime' })
}

function activateWorker(orca: OrcaWorkerApi, readIdentity: IdentityReader, readers: AgentReaders): void {
  let policyRevision = 0
  let focusRevision = 0
  let selectionRevision = 0
  let activeLookup: AbortController | null = null
  let inventoryRevision = 0
  let activeInventory: AbortController | null = null
  let observedWorkspaces = new Set<string>()
  let status: IamStatus = {
    mode: 'invalid', projectRules: 0, configuration: 'invalid', latest: null
  }
  const invalidateEditor = registerProjectPolicyEditor(orca, () => ({ focus: focusRevision, policy: policyRevision }))

  function invalidateSelection(): void {
    selectionRevision += 1
    activeLookup?.abort()
    activeLookup = null
    // No observation or selectors are ever posted to another surface.
    try { orca.panels.post('iam.selection.invalidated', {}) } catch { /* No open panel. */ }
  }

  function invalidateInventory(scope: 'workspace' | 'policy' | 'preference' = 'workspace'): void {
    inventoryRevision += 1
    activeInventory?.abort()
    activeInventory = null
    observedWorkspaces.clear()
    try { orca.panels.post('iam.agents.invalidated', { scope }) } catch { /* No open panel. */ }
  }

  function signalAgentChange(workspaceId: string | null | undefined): void {
    if (workspaceId && observedWorkspaces.has(workspaceId)) {
      try { orca.panels.post('iam.agents.changed', {}) } catch { /* No open panel. */ }
    }
  }

  function publish(next: IamStatus): void {
    status = next
    // Feedback is best effort and never awaited on the hook's decision path.
    try { orca.panels.post('iam.status.changed', next) } catch { /* No open panel. */ }
    const label = next.mode === 'invalid' ? 'invalid policy' : next.mode
    const feedback = next.latest?.effect === 'would-deny' ? ' · would deny'
      : next.latest?.effect === 'deny' ? ' · denied' : ''
    void orca.host.call('statusBar.update', {
      id: 'iam',
      text: `IAM: ${label}${feedback}`,
      tone: next.mode === 'invalid' || next.latest?.effect === 'deny' ? 'danger'
        : next.mode === 'audit' ? 'warning' : 'accent',
      tooltip: `${next.projectRules} project rules. New agent CLI launches only; native chats, resumes, restores and manual shell launches are outside coverage.`
    }).catch(() => undefined)
  }

  async function readPolicy(): Promise<Policy> {
    const raw = await orca.settings.get('policy')
    if (typeof raw !== 'string') throw new Error('Invalid IAM policy')
    return parsePolicyJson(raw)
  }

  function configured(policy: Policy, latest = status.latest): IamStatus {
    return {
      mode: policy.mode, projectRules: policy.projects.length,
      configuration: 'valid', latest
    }
  }

  async function refresh(): Promise<IamStatus> {
    const revision = policyRevision
    try {
      const policy = await readPolicy()
      if (revision === policyRevision) publish(configured(policy))
    } catch {
      if (revision === policyRevision) {
        publish({ mode: 'invalid', projectRules: 0, configuration: 'invalid', latest: status.latest })
      }
    }
    return status
  }

  async function projectFor(
    workspaceId: string | null,
    workspaceKind: 'worktree' | 'folder' | null = null
  ): Promise<string | null> {
    if (!workspaceId) return null
    const result = await orca.host.call('workspace.list')
    // No fallback to focus, command, paths, or a partly returned list.
    if (result.truncated) return null
    if (new Set(result.workspaces.map((row) => row.id)).size !== result.workspaces.length) return null
    const matches = result.workspaces.filter((row) => row.id === workspaceId)
    if (matches.length > 0) {
      if (matches.length !== 1) return null
      const row = matches[0]!
      const projectId = row.projectId
      if (workspaceKind && row.kind !== workspaceKind) {
        // Stock Orca emits worktree for a registered folder project's raw launch
        // key, while workspace.list calls that same exact public row a folder.
        // Corroborate the complete local project tuple; never infer from a path.
        if (workspaceKind !== 'worktree' || row.kind !== 'folder' || row.hostId !== 'local'
          || typeof projectId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(projectId)
          || typeof row.path !== 'string' || !row.path.length || workspaceId !== `${projectId}::${row.path}`) return null
        const projects = await orca.host.call('project.list')
        if (projects.truncated) return null
        const candidates = projects.projects.filter((project) => project.id === projectId)
        const project = candidates[0]
        if (candidates.length !== 1 || !project || project.hostId !== 'local'
          || project.kind !== 'folder' || project.path !== row.path) return null
      }
      return typeof projectId === 'string' && projectId.length > 0 ? projectId : null
    }

    // The documented legacy worktree ID is <repoId>::<worktreePath>. Only the opaque
    // repoId is used, never its path suffix. Public list IDs may instead be identity:….
    if (workspaceKind !== 'worktree') return null
    const separator = workspaceId.indexOf('::')
    if (separator < 1 || separator + 2 === workspaceId.length) return null
    const repoId = workspaceId.slice(0, separator)
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(repoId)) return null
    const projects = await orca.host.call('project.list')
    if (projects.truncated) return null
    const candidates = projects.projects.filter((row) => row.id === repoId)
    const project = candidates[0]
    if (candidates.length !== 1 || !project || project.kind !== 'git'
      || !project.hostId || !/^(local|ssh:[^\s|]+|runtime:[^\s|]+)$/.test(project.hostId)) return null
    const rows = result.workspaces.filter((row) => row.projectId === repoId)
    if (rows.length === 0 || rows.some((row) => row.kind !== 'worktree' || row.hostId !== project.hostId)) return null
    return project.id
  }

  orca.hooks.on('agent.launch.before', async (event: LaunchEvent) => {
    let policy: Policy
    try {
      policy = await readPolicy()
    } catch {
      publish({
        mode: 'invalid', projectRules: 0, configuration: 'invalid',
        latest: { effect: 'deny', reason: 'configuration-invalid' }
      })
      return { deny: INVALID_POLICY }
    }

    let projectId: string | null = null
    try {
      // The empty initial policy needs neither a project lookup nor identity data.
      if (policy.projects.length > 0) projectId = await projectFor(event.workspaceId, event.workspaceKind)
    } catch {
      publish(configured(policy, { effect: 'deny', reason: 'scope-unavailable' }))
      return { deny: UNAVAILABLE_SCOPE }
    }

    // Settings can change while the scope request is pending. Read again immediately
    // before deciding, and refuse a further change during that read. A newly added
    // rule after an initially empty policy sees unknown scope and is handled safely.
    const decisionRevision = policyRevision
    try {
      policy = await readPolicy()
      if (decisionRevision !== policyRevision) throw new Error('Policy changed')
    } catch {
      publish({
        mode: 'invalid', projectRules: 0, configuration: 'invalid',
        latest: { effect: 'deny', reason: 'configuration-invalid' }
      })
      return { deny: INVALID_POLICY }
    }

    // The launch hook has no trusted account proof. Never infer it from env or command.
    const decision = evaluate(policy, { projectId, provider: event.agent })
    const safe: SafeDecision = {
      effect: decision.effect,
      reason: SAFE_REASONS.has(decision.reason) ? decision.reason : 'input-invalid'
    }
    publish(configured(policy, safe))
    signalAgentChange(event.workspaceId)
    return decision.effect === 'deny' ? { deny: POLICY_DENIAL } : undefined
  })

  orca.panels.handle('iam.status', () => refresh())
  orca.commands.register('iam.status', () => refresh())

  // Focus is read only after a deliberate UI request, never while enforcing a launch.
  orca.panels.handle('iam.current-project', async (): Promise<CurrentProject> => {
    try {
      const context = await orca.host.call('workspace.readContext')
      if (!context?.workspaceId) return { projectId: null, diagnostic: 'no-workspace' }
      const projectId = await projectFor(context.workspaceId)
      return { projectId, diagnostic: projectId ? 'ready' : 'unresolved' }
    } catch {
      return { projectId: null, diagnostic: 'unavailable' }
    }
  })

  async function focusedLocalProject(): Promise<{ workspaceId: string; projectId: string } | null> {
    const context = await orca.host.call('workspace.readContext')
    if (!context?.workspaceId) return null
    const result = await orca.host.call('workspace.list')
    if (result.truncated || new Set(result.workspaces.map((row) => row.id)).size !== result.workspaces.length) return null
    const rows = result.workspaces.filter((row) => row.id === context.workspaceId)
    const row = rows[0]
    if (rows.length !== 1 || !row || row.hostId !== 'local'
      || typeof row.projectId !== 'string' || !row.projectId.length) return null
    return { workspaceId: context.workspaceId, projectId: row.projectId }
  }

  orca.panels.handle('iam.selection.check', async (input, caller): Promise<SelectionCheck> => {
    // A known panel contribution may request only one of two fixed providers.
    // There is no IPC input for executable, arguments, profile, project or identity.
    const fields = input && typeof input === 'object' && !Array.isArray(input)
      ? Object.getOwnPropertyDescriptors(input) : null
    const provider = fields?.provider && 'value' in fields.provider ? fields.provider.value : null
    if (!fields || Reflect.ownKeys(fields).length !== 1 || !fields.provider?.enumerable
      || (provider !== 'claude' && provider !== 'codex')
      || caller.panel.surface !== 'panel' || caller.panel.contributionId !== 'status') {
      return { state: 'invalid-request', provider: null }
    }
    const selectedProvider: IdentityProvider = provider
    const request = ++selectionRevision
    activeLookup?.abort()
    const controller = new AbortController()
    activeLookup = controller
    const abort = (): void => controller.abort()
    caller.signal.addEventListener('abort', abort, { once: true })
    if (caller.signal.aborted) controller.abort()
    const policyAtStart = policyRevision
    const focusAtStart = focusRevision
    const stale = (): boolean => controller.signal.aborted || request !== selectionRevision
      || policyAtStart !== policyRevision || focusAtStart !== focusRevision
    try {
      const text = await orca.settings.get('policy')
      let policy: Policy
      try {
        if (typeof text !== 'string') throw new Error('Invalid IAM policy')
        policy = parsePolicyJson(text)
      } catch {
        return { state: 'invalid-policy', provider: selectedProvider }
      }
      const before = await focusedLocalProject()
      if (stale()) return { state: 'stale', provider: selectedProvider }
      if (!before) return { state: 'unsupported', provider: selectedProvider }

      const result = await readIdentity(selectedProvider, { signal: controller.signal })
      if (stale()) return { state: 'stale', provider: selectedProvider }
      if (result.state !== 'ok') return { state: result.state, provider: selectedProvider }

      const after = await focusedLocalProject()
      const currentText = await orca.settings.get('policy')
      if (stale() || !after || before.workspaceId !== after.workspaceId
        || before.projectId !== after.projectId || text !== currentText) {
        return { state: 'stale', provider: selectedProvider }
      }
      const selection = validateSelectedIdentity(selectedProvider, result.selection)
      if (selection.kind === 'unknown' && selection.reason === 'invalid-output') {
        return { state: 'unavailable', provider: selectedProvider }
      }
      const comparison = compareSelectedIdentity(policy, {
        projectId: after.projectId, provider: selectedProvider
      }, selection)
      if (comparison.reason === 'selection-invalid' || comparison.reason === 'selection-provider-mismatch') {
        return { state: 'unavailable', provider: selectedProvider }
      }
      return {
        state: 'checked', projectId: after.projectId, provider: selectedProvider,
        selection, comparison
      }
    } catch {
      return { state: stale() ? 'stale' : 'unavailable', provider: selectedProvider }
    } finally {
      caller.signal.removeEventListener('abort', abort)
      if (activeLookup === controller) activeLookup = null
    }
  })

  orca.panels.handle('iam.auto-detect.set', async (enabled, caller) => {
    if (typeof enabled !== 'boolean' || caller.signal.aborted
      || caller.panel.surface !== 'panel' || caller.panel.contributionId !== 'status') return { saved: false }
    await orca.settings.set('autoDetectAccounts', enabled)
    return { saved: true }
  })

  orca.panels.handle('iam.agents.list', async (input, caller): Promise<AgentInventoryReply> => {
    const empty = (error: AgentInventory['error']): AgentInventory => ({
      snapshot: projectOpenAgents({ context: null, workspaces: null, batches: [] }),
      detection: 'not-requested', native: 'unavailable', error, observations: {}, omittedRows: 0
    })
    const fields = input && typeof input === 'object' && !Array.isArray(input)
      ? Object.getOwnPropertyDescriptors(input) : null
    const detect = fields?.detectAccounts && 'value' in fields.detectAccounts ? fields.detectAccounts.value : null
    const expected = fields?.expectedProjectId && 'value' in fields.expectedProjectId ? fields.expectedProjectId.value : undefined
    const reveal = fields?.revealConflict?.enumerable && 'value' in fields.revealConflict
      ? parseConflictTarget(fields.revealConflict.value) : null
    if (!fields || Reflect.ownKeys(fields).some((key) => key !== 'detectAccounts' && key !== 'expectedProjectId' && key !== 'revealConflict')
      || !fields.detectAccounts?.enumerable || (fields.revealConflict && (!detect || !reveal))
      || typeof detect !== 'boolean' || caller.panel.surface !== 'panel' || caller.panel.contributionId !== 'status') {
      return empty('invalid-request')
    }
    if (expected !== undefined && (typeof expected !== 'string' || !expected.length || expected.length > 1024)) return empty('invalid-request')
    if (detect && expected === undefined) return empty('invalid-request')
    activeInventory?.abort()
    const controller = new AbortController()
    activeInventory = controller
    const request = ++inventoryRevision
    const revision = focusRevision
    const policyAtStart = policyRevision
    const abort = (): void => controller.abort()
    caller.signal.addEventListener('abort', abort, { once: true })
    if (caller.signal.aborted) controller.abort()
    const stale = (): boolean => controller.signal.aborted || request !== inventoryRevision
      || revision !== focusRevision || policyAtStart !== policyRevision
    try {
      const policyText = await orca.settings.get('policy')
      let observedPolicy: Policy | null = null
      try { if (typeof policyText === 'string') observedPolicy = parsePolicyJson(policyText) } catch { /* Unknown comparison. */ }
      const context = await orca.host.call('workspace.readContext')
      const workspaces = await orca.host.call('workspace.list')
      const focus = workspaces.workspaces.filter((row) => row.id === context?.workspaceId)
      if (!context?.workspaceId || focus.length !== 1 || focus[0]?.hostId !== 'local' || !focus[0]?.projectId
        || new Set(workspaces.workspaces.map((row) => row.id)).size !== workspaces.workspaces.length) return empty(null)
      const projectId = focus[0].projectId
      // A client expectation may only refuse a changed scope; it never selects one.
      if (expected !== undefined && expected !== projectId) return empty('stale')
      const projectWorkspaces = workspaces.workspaces.filter((row) => row.projectId === projectId && row.hostId === 'local')
      const targets = [focus[0], ...projectWorkspaces.filter((row) => row.id !== focus[0]!.id)].slice(0, OPEN_AGENT_WORKSPACE_LIMIT)
      observedWorkspaces = new Set(targets.flatMap((row) => [row.id, `${row.projectId}::${row.path}`]))
      const batches: { workspaceId: string; agents: unknown; terminals: unknown }[] = []
      const terminalClaude: { workspaceId: string; workspacePath: string; terminalId: string; sessionId: string }[] = []
      for (let start = 0; start < targets.length && !stale(); start += 4) {
        const group = await Promise.all(targets.slice(start, start + 4).map(async (target) => {
          try {
            const [agents, terminals] = await Promise.all([
              orca.host.call('agents.list', { workspaceId: target.id }),
              orca.host.call('terminal.list', { workspaceId: target.id })
            ])
            if (detect) for (const agent of agents.agents) {
              if (agent.agent === 'claude' && agent.terminalId && agent.sessionId
                && terminals.terminals.some((terminal) => terminal.id === agent.terminalId)) {
                terminalClaude.push({ workspaceId: target.id, workspacePath: target.path, terminalId: agent.terminalId, sessionId: agent.sessionId })
              }
            }
            return { workspaceId: target.id, agents, terminals }
          } catch { return { workspaceId: target.id, agents: null, terminals: null } }
        }))
        batches.push(...group)
      }
      if (stale()) return empty('stale')
      const nativeTargets = targets.map((target) => ({
        workspaceId: target.id, projectId, path: target.path, kind: target.kind
      }))
      let native = await readers.readNative(nativeTargets, { includeAccounts: false, signal: controller.signal })
      if (stale()) return empty('stale')
      let nativeRows = native.state === 'ok' ? native.rows : []
      const rosters: AccountRoster[] = []
      let conflicts: ReadonlyMap<string, ConflictEmails> | undefined
      let detection: AgentInventory['detection'] = detect ? 'ready' : 'not-requested'
      if (detect) {
        const providers = new Set<IdentityProvider>()
        if (terminalClaude.length) providers.add('claude')
        for (const row of nativeRows) if (row.provider === 'claude' || row.provider === 'codex') providers.add(row.provider)
        const results = await Promise.all([...providers].map((provider) => readers.readRoster(provider, {
          signal: controller.signal, includeConflicts: !!reveal && provider === 'claude'
        })))
        for (const result of results) {
          if (result.state === 'ok' && result.roster.state === 'ready') {
            rosters.push(result.roster)
            if (reveal && result.roster.provider === 'claude') conflicts = result.conflicts
          } else detection = 'partial'
        }
        if (stale()) return empty('stale')
        if (native.state === 'ok') {
          native = await readers.readNative(nativeTargets, { includeAccounts: true, rosters, signal: controller.signal })
          nativeRows = native.state === 'ok' ? native.rows : []
        }
        if (native.state !== 'ok') detection = native.state === 'unsupported' && !terminalClaude.length ? 'unsupported' : 'partial'
      }
      const sessionProfiles: SessionProfileMatch[] = []
      const claudeRoster = rosters.find((roster) => roster.provider === 'claude')
      if (detect && claudeRoster && terminalClaude.length && !stale()) {
        const profiles = await readers.readClaudeProfiles({ targets: terminalClaude, roster: claudeRoster, signal: controller.signal })
        if (profiles.state === 'ok') {
          sessionProfiles.push(...profiles.matches)
          if (profiles.partial) detection = 'partial'
        } else detection = 'partial'
      }
      const after = await orca.host.call('workspace.readContext')
      const current = await orca.host.call('workspace.list')
      const currentPolicyText = await orca.settings.get('policy')
      const afterFocus = current.workspaces.filter((row) => row.id === context.workspaceId)
      if (stale() || after?.workspaceId !== context.workspaceId || afterFocus.length !== 1
        || afterFocus[0]?.projectId !== projectId || afterFocus[0]?.hostId !== 'local'
        || targets.some((target) => !current.workspaces.some((row) => row.id === target.id
          && row.projectId === projectId && row.hostId === 'local' && row.path === target.path && row.kind === target.kind))
        || currentPolicyText !== policyText) return empty('stale')
      const snapshot = projectOpenAgents({ context, workspaces, batches, nativeRows,
        nativeTruncated: native.state !== 'ok' || native.truncated, rosters, sessionProfiles })
      const observations: AgentInventory['observations'] = Object.fromEntries(observedPolicy ? snapshot.rows.map((row) => [row.key,
        compareAgentObservation(observedPolicy!, {
          projectId: snapshot.projectId, provider: row.provider, account: row.account, accountId: row.details.accountId
        })
      ]) : [])
      let result: AgentInventory = { snapshot, observations, detection,
        native: native.state === 'ok' ? 'ready' : native.state, error: null, omittedRows: 0 }
      // Bound private IPC independently of row/label caps; never silently drop rows.
      const bytes = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).length
      let size = bytes({ ...result, snapshot: { ...snapshot, rows: [] }, observations: {} })
      let count = 0
      for (const row of snapshot.rows) {
        const extra = bytes(row) + (count ? 1 : 0)
          + (observations[row.key] ? bytes({ [row.key]: observations[row.key] }) - 2 + (count ? 1 : 0) : 0)
        if (size + extra > 262_080) break // Reserve changing counters and delimiters.
        size += extra
        count += 1
      }
      if (count < snapshot.rows.length) {
        const rows = snapshot.rows.slice(0, count)
        result = { ...result, snapshot: { ...snapshot, rows, partial: true }, omittedRows: snapshot.rows.length - count,
          observations: Object.fromEntries(rows.filter((row) => observations[row.key]).map((row) => [row.key, observations[row.key]!])) }
      }
      // A one-shot reveal is bound to a freshly checked, still-visible session.
      // Never add it to the snapshot, policy inputs, worker state or status events.
      if (reveal && conflicts && snapshot.projectId === expected) {
        const pair = revealConflict(reveal, result.snapshot, nativeRows, sessionProfiles, conflicts)
        if (pair) {
          const reply = { ...result, revealedConflict: pair }
          if (bytes(reply) <= 262_080) return reply
        }
      }
      return result
    } catch { return empty(stale() ? 'stale' : 'unavailable') }
    finally {
      caller.signal.removeEventListener('abort', abort)
      if (activeInventory === controller) activeInventory = null
    }
  })

  let lastWorkspace: string | undefined
  orca.events.on('workspace.changed', ({ context }) => {
    // Orca also emits this for opening, closing and renaming terminals.
    // A title change must not cancel an in-flight scan or reset the editor.
    const workspaceId = context?.workspaceId
    if (workspaceId && workspaceId === lastWorkspace) return
    lastWorkspace = workspaceId
    focusRevision += 1
    invalidateEditor()
    invalidateSelection()
    invalidateInventory()
  })
  orca.events.on('agent.status.changed', (event) => signalAgentChange(event.workspaceListId ?? event.workspaceId))

  orca.settings.onDidChange(({ key }) => {
    if (key === 'autoDetectAccounts') invalidateInventory('preference')
    if (key === 'policy') {
      policyRevision += 1
      invalidateEditor()
      invalidateSelection()
      invalidateInventory('policy')
      status = { ...status, latest: null }
      void refresh()
    }
  })
  void refresh()
}

// Dependency injection is used only by stand-in-host tests. It is never an IPC option.
export function createWorker(readIdentity: IdentityReader, readers: Partial<AgentReaders> = {}): (orca: OrcaWorkerApi) => void {
  return (orca) => activateWorker(orca, readIdentity, { ...testReaders, ...readers })
}

export default function activate(orca: OrcaWorkerApi): void {
  activateWorker(orca, readLocalSelectedIdentity, {
    readNative: readNativeSessionMetadata, readRoster: readLocalAccountRoster,
    readClaudeProfiles: readClaudeSessionProfiles
  })
}
