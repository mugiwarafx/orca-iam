import {
  atom, read, set, on, plugin, env, Badge, Box, Button, Callout, Collapsible, EmptyState, Heading, Image, Input,
  KeyValue, Row, Select, Spinner, Stack, Switch, Text, type PanelContext, type ReadonlyAtom
} from 'orca'
import type { IdentityProvider } from './core/identity'
import type { AgentInventory, CurrentProject, IamStatus, SelectionCheck } from './protocol'
import { ProjectPolicyEditor, openProjectEditor, resetProjectEditor, invalidateProjectEditor } from './policy-editor'

const status = atom<IamStatus | null>(null)
const unavailable = atom(false)
const lookingUp = atom(false)
const currentProject = atom<CurrentProject | null>(null)
const selectionProvider = atom<IdentityProvider>('claude')
const selectionCheck = atom<SelectionCheck | null>(null)
const checkingSelection = atom(false)
const revealSelection = atom(false)
let lookupController: AbortController | null = null
let selectionGeneration = 0
const inventory = atom<AgentInventory | null>(null)
const loadingAgents = atom(false)
const agentError = atom(false)
const agentsChanged = atom(false)
let inventoryController: AbortController | null = null
let inventoryGeneration = 0
const detectionEnabled = atom(false)
const detectionProject = atom<string | null>(null)
const agentPage = atom(0)
const PAGE_SIZE = 20
let visibleAtom: ReadonlyAtom<boolean> | null = null
let wasVisible = true
let refreshTimer: ReturnType<typeof setTimeout> | null = null
let lastRefresh = 0
let refreshPending = false
const isVisible = (): boolean => !visibleAtom || read(visibleAtom)

function scheduleRefresh(): void {
  if (!isVisible() || refreshTimer) return
  if (read(loadingAgents)) { refreshPending = true; return }
  refreshTimer = setTimeout(() => {
    refreshTimer = null
    if (isVisible()) void refreshAgents(read(detectionEnabled), true)
  }, Math.max(350, 5_000 - (Date.now() - lastRefresh)))
}

function clearInventory(): void {
  inventoryGeneration += 1
  inventoryController?.abort()
  inventoryController = null
  set(inventory, null)
  set(loadingAgents, false)
  set(agentError, false)
  set(agentsChanged, false)
  set(agentPage, 0)
}

async function refreshAgents(detectAccounts = false, preserveCurrent = false): Promise<void> {
  if (!isVisible()) return
  inventoryGeneration += 1
  const generation = inventoryGeneration
  inventoryController?.abort()
  const controller = new AbortController()
  inventoryController = controller
  if (!preserveCurrent) set(inventory, null)
  set(agentPage, 0)
  lastRefresh = Date.now()
  set(loadingAgents, true)
  set(agentError, false)
  set(agentsChanged, false)
  try {
    const expected = detectAccounts ? read(detectionProject) : null
    const result = await plugin.request('iam.agents.list', { detectAccounts, ...(expected ? { expectedProjectId: expected } : {}) }, {
      signal: controller.signal, timeoutMs: 20_000
    })
    if (generation === inventoryGeneration && !controller.signal.aborted) {
      set(inventory, result)
      if (result.error === 'stale' && expected) {
        set(detectionEnabled, false)
        set(detectionProject, null)
        refreshPending = true
      } else if (detectAccounts && result.snapshot.state === 'ready' && result.snapshot.projectId === expected && result.detection !== 'unsupported') set(detectionProject, result.snapshot.projectId)
      else if (detectAccounts) { set(detectionEnabled, false); set(detectionProject, null) }
    }
  } catch {
    if (generation === inventoryGeneration && !controller.signal.aborted) {
      set(inventory, null)
      set(agentError, true)
      set(detectionEnabled, false)
      set(detectionProject, null)
    }
  } finally {
    if (generation === inventoryGeneration) {
      set(loadingAgents, false)
      inventoryController = null
      if (refreshPending) { refreshPending = false; scheduleRefresh() }
    }
  }
}

function workspaceChanged(): void {
  if (!read(detectionProject)) set(detectionEnabled, false)
  clearInventory()
  if (refreshTimer) clearTimeout(refreshTimer)
  refreshTimer = null
  scheduleRefresh()
}

function clearSelection(): void {
  selectionGeneration += 1
  lookupController?.abort()
  lookupController = null
  set(selectionCheck, null)
  set(revealSelection, false)
  set(checkingSelection, false)
}

async function checkSelectedAccount(): Promise<void> {
  clearSelection()
  const generation = selectionGeneration
  const provider = read(selectionProvider)
  const controller = new AbortController()
  lookupController = controller
  set(checkingSelection, true)
  try {
    const result = await plugin.request('iam.selection.check', { provider }, {
      signal: controller.signal, timeoutMs: 6_000
    })
    if (generation === selectionGeneration && !controller.signal.aborted) set(selectionCheck, result)
  } catch {
    if (generation === selectionGeneration && !controller.signal.aborted) {
      set(selectionCheck, { state: 'unavailable', provider })
    }
  } finally {
    if (generation === selectionGeneration) {
      set(checkingSelection, false)
      lookupController = null
    }
  }
}

async function refresh(): Promise<void> {
  try {
    set(status, await plugin.request('iam.status'))
    set(unavailable, false)
  } catch {
    set(unavailable, true)
  }
}

async function lookUpCurrentProject(): Promise<void> {
  set(lookingUp, true)
  set(currentProject, null)
  try {
    set(currentProject, await plugin.request('iam.current-project'))
  } catch {
    set(currentProject, { projectId: null, diagnostic: 'unavailable' })
  } finally {
    set(lookingUp, false)
  }
}

export function setup(ctx: PanelContext): () => void {
  visibleAtom = ctx.visible
  wasVisible = read(ctx.visible)
  let receivedWorkspace = false
  ctx.subscriptions.push(plugin.on('iam.status.changed', (next) => {
    set(status, next)
    set(unavailable, false)
  }))
  ctx.subscriptions.push(plugin.on('iam.selection.invalidated', clearSelection))
  ctx.subscriptions.push(plugin.on('iam.policy.invalidated', invalidateProjectEditor))
  ctx.subscriptions.push(plugin.on('iam.agents.invalidated', ({ scope }) => {
    if (scope === 'policy') {
      clearInventory()
      scheduleRefresh()
    }
  }))
  ctx.subscriptions.push(plugin.on('iam.agents.changed', () => {
    set(agentsChanged, true)
    scheduleRefresh()
  }))
  ctx.subscriptions.push(on('workspace.changed', () => {
    set(currentProject, null)
    clearSelection()
    resetProjectEditor()
    if (!receivedWorkspace && read(loadingAgents) && !read(inventory)) receivedWorkspace = true
    else { receivedWorkspace = true; workspaceChanged() }
  }))
  void refresh()
  if (wasVisible) void refreshAgents(false)
  return () => {
    selectionGeneration += 1
    lookupController?.abort()
    lookupController = null
    if (refreshTimer) clearTimeout(refreshTimer)
    refreshTimer = null
    clearInventory()
    clearSelection()
    resetProjectEditor()
    set(detectionEnabled, false)
    set(detectionProject, null)
    visibleAtom = null
  }
}

export default function Panel() {
  const visible = isVisible()
  if (visible !== wasVisible) {
    wasVisible = visible
    queueMicrotask(() => {
      if (!visible) {
        if (refreshTimer) clearTimeout(refreshTimer)
        refreshTimer = null
        clearInventory()
        clearSelection()
        resetProjectEditor()
        set(detectionEnabled, false)
        set(detectionProject, null)
      } else void refreshAgents(false)
    })
  }
  if (!visible) return null
  const snapshot = read(status)
  const project = read(currentProject)
  const selection = read(selectionCheck)
  const agents = read(inventory)
  const page = read(agentPage)
  const rows = agents?.snapshot.rows.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE) ?? []
  const mark = env.theme.colorScheme === 'light'
    ? 'assets/brand/iam-icona-blanc.png' : 'assets/brand/iam-icona-negre.png'
  const mode = read(unavailable) ? undefined : snapshot?.mode
  const badge = read(unavailable) ? 'UNAVAILABLE' : mode === 'audit' ? 'AUDIT' : mode === 'enforce' ? 'ENFORCE'
    : mode === 'invalid' ? 'INVALID POLICY' : 'CHECKING'
  return (
    <Box padding="md">
      <Stack gap="md">
        <Row justify="between" align="center" wrap>
          <Row gap="sm" align="center">
            <Box width={32} height={32} shrink={false}>
              <Image src={mark} alt="Identity and Access Management for Orca" size="full" fit="contain" />
            </Box>
            <Heading level={1}>IAM</Heading>
          </Row>
          <Row gap="sm" align="center" wrap>
            <Badge tone={mode === 'audit' ? 'warning' : mode === 'enforce' ? 'accent'
              : mode === 'invalid' || read(unavailable) ? 'danger' : 'neutral'}>{badge}</Badge>
            <Button variant="outline" size="sm" icon="settings" onPress={openProjectEditor}>Set up policies</Button>
          </Row>
        </Row>
        <ProjectPolicyEditor />
        <Stack gap="sm">
          <Row justify="between" align="center" wrap>
            <Heading level={2}>{agents?.snapshot.state === 'ready' ? `${agents.snapshot.rows.length} agents` : 'Project agents'}</Heading>
            <Button variant="ghost" size="sm" icon="refresh" disabled={read(loadingAgents)} onPress={() => refreshAgents(read(detectionEnabled))}>Refresh agents</Button>
          </Row>
          <Text muted size="sm">{agents?.snapshot.state === 'ready'
            ? `Current workspace: ${agents.snapshot.currentWorkspaceLabel}`
            : 'Focus a local project workspace to see its open agents.'}</Text>
          <Row gap="sm" align="center" wrap>
            <Button variant="outline" size="sm" icon="search" disabled={read(loadingAgents) || !agents?.snapshot.projectId} onPress={() => {
              const project = read(inventory)?.snapshot.projectId
              if (!project) return
              set(detectionEnabled, true)
              set(detectionProject, project)
              return refreshAgents(true)
            }}>{read(detectionEnabled) ? 'Recheck accounts' : 'Detect accounts'}</Button>
            {read(detectionEnabled) && <Button variant="ghost" size="sm" onPress={() => { set(detectionEnabled, false); set(detectionProject, null); return refreshAgents(false) }}>Stop detection</Button>}
          </Row>
          {read(detectionEnabled) && <Text muted size="xs">Watching accounts for this project while this panel is visible.</Text>}
          {read(loadingAgents) && <Spinner label="Reading project agents" />}
          {read(agentError) || agents?.error ? (
            <Callout tone="warning" title="Agent list unavailable">The project or request changed, or the local source could not answer. Refresh the list.</Callout>
          ) : agents?.snapshot.rows.length ? (
            <Stack gap="sm">
              {rows.map((agent) => {
                const providerIcon = agent.provider === 'claude' || agent.provider === 'claude-agent-teams' ? 'assets/providers/claude.png'
                  : agent.provider === 'codex' ? `assets/providers/openai-${env.theme.colorScheme}.png` : null
                const evidence = agent.account.evidence === 'last-launch' ? 'Last launch'
                  : agent.account.evidence === 'system-profile-now' ? 'System profile now'
                  : agent.account.evidence === 'session-profile' ? 'Session profile' : null
                const flag = agents.observations[agent.key]
                const violation = flag?.outcome === 'violation'
                const unknown = !flag || flag.outcome === 'unknown'
                const systemDiffers = flag?.reason === 'system-profile-now-mismatch'
                return (
                  <Box key={agent.key} direction="row" gap="sm" align="center" padding="xs" background={violation ? 'danger' : agent.currentWorkspace ? 'muted' : 'none'} radius="sm">
                    <Box width={2} height={28} shrink={false} background={violation ? 'danger' : unknown ? 'warning' : agent.state === 'working' ? 'accent' : 'muted'} />
                    {providerIcon ? <Box width={20} height={20} shrink={false}><Image src={providerIcon} alt={agent.providerLabel} size="full" fit="contain" /></Box> : <Text muted size="xs">{agent.providerLabel}</Text>}
                    <Box direction="column" grow shrink gap="none">
                      <Text size="sm" weight="semibold" truncate>{agent.title}{agent.active === true ? ' · Active tab' : ''}</Text>
                      {violation && <Text size="xs" tone="danger" weight="semibold">Policy mismatch</Text>}
                      {systemDiffers && <Text size="xs" tone="warning" weight="semibold">System profile differs</Text>}
                      <Text size="xs" tone={unknown && agents.detection !== 'not-requested' ? 'warning' : 'neutral'} truncate>{agent.account.email
                        ? `${agent.account.email}${evidence ? ` · ${evidence}` : ''}`
                        : agents.detection === 'not-requested' ? `${agent.providerLabel} · Not checked`
                        : agent.account.state === 'unsupported' ? 'Account detection unsupported' : 'Account unavailable'}</Text>
                    </Box>
                  </Box>
                )
              })}
              {agents.snapshot.rows.length > PAGE_SIZE && <Row justify="between" align="center">
                <Button variant="ghost" size="sm" disabled={page === 0} onPress={() => set(agentPage, page - 1)}>Previous agents</Button>
                <Text muted size="xs">{page * PAGE_SIZE + 1}–{Math.min((page + 1) * PAGE_SIZE, agents.snapshot.rows.length)} of {agents.snapshot.rows.length}</Text>
                <Button variant="ghost" size="sm" disabled={(page + 1) * PAGE_SIZE >= agents.snapshot.rows.length} onPress={() => set(agentPage, page + 1)}>Next agents</Button>
              </Row>}
              <Collapsible title="Agent details">
                <Stack gap="md">
                  <Text muted size="sm">Account labels describe local observations, not live authentication proof. Highlighted rows belong to the current workspace; an exact active tab may be unavailable.</Text>
                  {(agents.snapshot.unlinkedStatuses ?? 0) > 0 && <Text muted size="sm">{agents.snapshot.unlinkedStatuses} unlinked agent statuses are outside the terminal list.</Text>}
                  {rows.map((agent) => <Stack key={agent.key} gap="xs">
                    <Text weight="medium">{agent.title}</Text>
                    <Text size="sm">Email: {agent.account.email ?? 'Unavailable'}</Text>
                    <Text muted size="sm">Evidence: {agent.account.evidence === 'last-launch' ? 'Last launch'
                      : agent.account.evidence === 'system-profile-now' ? 'System profile now'
                      : agent.account.evidence === 'session-profile' ? 'Session profile' : 'Not detected'}</Text>
                    {agents.observations[agent.key]?.reason === 'system-profile-now-mismatch' && <Text tone="warning" size="sm">The current system profile differs from this project's account rule. It describes today's local profile, not the launch account or live authentication.</Text>}
                    <KeyValue items={[
                      { label: 'Workspace', value: agent.workspaceLabel },
                      { label: 'Surface and state', value: `${agent.surface} · ${agent.state}` },
                      { label: 'Policy observation', value: agents.observations[agent.key]?.reason ?? 'Policy unavailable' },
                      { label: 'Terminal ID', value: agent.details.terminalId ?? '—', code: true },
                      { label: 'Session ID', value: agent.details.sessionId ?? '—', code: true },
                      { label: 'Tab ID', value: agent.details.tabId ?? '—', code: true },
                      { label: 'Managed account ID', value: agent.details.accountId ?? '—', code: true }
                    ]} />
                  </Stack>)}
                </Stack>
              </Collapsible>
            </Stack>
          ) : agents && !read(loadingAgents) ? (
            <Stack gap="sm">
              <EmptyState title="No open agents found" description="Detect accounts to check local chat tabs too. Native metadata may be unavailable on unsupported hosts." />
              {(agents.snapshot.unlinkedStatuses ?? 0) > 0 && <Collapsible title="Agent details">
                <Text muted size="sm">{agents.snapshot.unlinkedStatuses} unlinked agent statuses are outside the terminal list.</Text>
              </Collapsible>}
            </Stack>
          ) : null}
          {agents?.snapshot.partial && <Text tone="warning" size="sm">This is a partial project snapshot. Some workspaces or metadata sources could not be read.</Text>}
          {!!agents?.omittedRows && <Text tone="warning" size="sm">{agents.omittedRows} more agents omitted to keep the response within its size limit.</Text>}
          {agents?.detection === 'partial' && <Text tone="warning" size="sm">Some accounts could not be detected. Unavailable identities stay unknown.</Text>}
          {agents?.detection === 'unsupported' && <Text tone="warning" size="sm">Account detection is unavailable on this host.</Text>}
          {read(agentsChanged) && <Text tone="warning" size="sm">Agents changed. Refresh the list or detect accounts again.</Text>}
        </Stack>
        <Collapsible title="Policy and account checks">
        <Stack gap="md">
        <Text muted>Identity and Access Management for Orca</Text>
        {read(unavailable) ? (
          <Callout tone="danger" title="Status unavailable">The worker could not answer. No launch decision is shown.</Callout>
        ) : snapshot ? (
          <Stack gap="sm">
            <Text>{mode === 'audit' ? 'Policy denials are reported and covered launches continue.'
              : mode === 'enforce' ? 'Policy denials block covered launches.'
              : 'Fix Policy JSON in Orca Settings. Covered launches are blocked.'}</Text>
            <KeyValue items={[
              { label: 'Project rules', value: String(snapshot.projectRules) },
              { label: 'Account proof', value: 'Unavailable' },
              { label: 'Latest outcome', value: snapshot.latest?.effect ?? 'No launch checked' },
              { label: 'Latest reason', value: snapshot.latest?.reason ?? '—' }
            ]} />
            {snapshot.configuration === 'valid' && snapshot.projectRules === 0 && (
              <Callout tone="neutral" title="No project rules">The initial policy allows covered launches. Add rules in the Policy JSON setting.</Callout>
            )}
          </Stack>
        ) : <Spinner label="Reading policy status" />}
        <Button variant="outline" size="sm" icon="refresh" onPress={refresh}>Refresh status</Button>
        <Callout tone="warning" title="Coverage: new agent CLI launches">
          Native chats, resumes, restores and manual shell launches are outside coverage. Account allowlists stay unverified and are refused in enforce mode.
        </Callout>
        <Stack gap="sm">
          <Heading level={2}>Selected account advisory</Heading>
          <Text muted>For the focused local project only. This button queries Orca’s local CLI; Orca may refresh saved account metadata.</Text>
          <Select label="Account provider" value={read(selectionProvider)} options={[
            { value: 'claude', label: 'Claude' }, { value: 'codex', label: 'Codex' }
          ]} onChange={(value) => {
            if (value === 'claude' || value === 'codex') {
              clearSelection()
              set(selectionProvider, value)
            }
          }} />
          <Row gap="sm" wrap>
            <Button variant="outline" icon="search" disabled={read(checkingSelection)} onPress={checkSelectedAccount}>Check selected account</Button>
            <Button variant="ghost" disabled={!selection && !read(checkingSelection)} onPress={clearSelection}>Clear result</Button>
          </Row>
          {read(checkingSelection) && <Spinner label="Checking the local selection" />}
          {selection?.state === 'checked' ? (
            <Stack gap="sm">
              <Callout tone={selection.comparison.outcome === 'match' || selection.comparison.outcome === 'unrestricted' ? 'neutral' : 'warning'} title="Selection snapshot">
                {selection.selection.kind === 'unknown' ? 'The selected account could not be resolved for this policy snapshot.'
                  : selection.comparison.outcome === 'match' ? 'The selected account matches this policy snapshot.'
                  : selection.comparison.outcome === 'mismatch' ? 'The selected account does not match this policy snapshot.'
                  : selection.comparison.outcome === 'provider-denied' ? 'This provider is denied by this policy snapshot.'
                  : selection.comparison.outcome === 'unrestricted' ? 'This policy snapshot does not restrict the selected account.'
                  : 'The selected account could not be resolved for this policy snapshot.'}
              </Callout>
              <KeyValue items={[
                { label: 'Snapshot provider', value: selection.provider === 'claude' ? 'Claude' : 'Codex' },
                { label: 'Snapshot project ID', value: selection.projectId, code: true },
                { label: 'Selection kind', value: selection.selection.kind },
                { label: 'Selection detail', value: selection.selection.reason },
                { label: 'Policy comparison', value: selection.comparison.reason }
              ]} />
              {(selection.selection.email || selection.selection.accountId) && (
                <Switch label="Show account selectors" checked={read(revealSelection)} onChange={(value) => set(revealSelection, value)} />
              )}
              {read(revealSelection) && (
                <Stack gap="xs">
                  {selection.selection.email && <Input label="Observed email" value={selection.selection.email} />}
                  {selection.selection.accountId && <Input label="Managed account ID" value={selection.selection.accountId} />}
                  <Text muted size="sm">Select and copy a value into Policy JSON. Clear this result when finished.</Text>
                </Stack>
              )}
            </Stack>
          ) : selection ? (
            <Callout tone="warning" title="Selection check unavailable">
              {selection.state === 'unsupported' ? 'This check needs a supported local Orca installation and an exact local project mapping.'
                : selection.state === 'invalid-policy' ? 'Validate Policy JSON in Orca Settings before checking a selection.'
                : selection.state === 'stale' ? 'The project, policy or request changed. Run a fresh check.'
                : 'The local selection could not be read. Run a fresh check when Orca is ready.'}
            </Callout>
          ) : null}
          <Text muted size="sm">A selected-account snapshot is advisory. It does not prove the account a launch will use. Launch account rules remain unverified.</Text>
        </Stack>
        <Stack gap="sm">
          <Heading level={2}>Configure a project</Heading>
          <Text muted>Focus the target workspace, then look up its project ID for Policy JSON.</Text>
          <Button variant="outline" icon="search" disabled={read(lookingUp)} onPress={lookUpCurrentProject}>Show current project ID</Button>
          {project?.projectId ? (
            <Stack gap="xs">
              <Input label="Project ID from the focused workspace" value={project.projectId} />
              <Text muted size="sm">Select and copy this lookup snapshot. Repeat after switching workspaces.</Text>
            </Stack>
          ) : project ? (
            <Text tone="warning">{project.diagnostic === 'no-workspace' ? 'No focused workspace is available.'
              : project.diagnostic === 'unresolved' ? 'The host did not provide an exact project mapping for this workspace.'
              : 'Project lookup is unavailable. Try again when the host is ready.'}</Text>
          ) : null}
        </Stack>
        </Stack>
        </Collapsible>
      </Stack>
    </Box>
  )
}
