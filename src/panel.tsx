import {
  atom, read, set, on, plugin, settings, env, Badge, Box, Button, Callout, Collapsible, EmptyState, Heading, Image, Input,
  KeyValue, Row, Select, Spinner, Stack, Switch, Text, type PanelContext, type ReadonlyAtom
} from 'orca'
import { providerIconPath } from './core/providers'
import type { ConflictEmails, IdentityProvider } from './core/identity'
import type { ConflictTarget, OpenAgentRow } from './core/agents'
import type { AgentInventory, CurrentProject, IamStatus, SelectionCheck } from './protocol'
import { ProjectPolicyEditor, openProjectEditor, resetProjectEditor, invalidateProjectEditor } from './policy-editor'

// Component panels cannot import the JSON manifest. Tests verify this label
// against the manifest and package versions for every release.
const VERSION = '0.3.5'
const showUpdates = atom(false)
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
let inventoryController: AbortController | null = null
// Remember only the preference. The project scope and all account data are ephemeral.
const autoDetect = atom(false)
const savingPreference = atom(false)
const preferenceError = atom(false)
const detectionProject = atom<string | null>(null)
const agentPage = atom(0)
type ConflictView = { target: ConflictTarget } & (
  { state: 'loading' | 'failed' } | { state: 'shown'; emails: ConflictEmails }
)
const conflictView = atom<ConflictView | null>(null)
let hideTimer: ReturnType<typeof setTimeout> | null = null
function hideEmails(): void {
  if (hideTimer !== null) clearTimeout(hideTimer)
  hideTimer = null
  set(conflictView, null)
}
function matchesConflict(row: OpenAgentRow, target: ConflictTarget): boolean {
  return row.account.state === 'profile-conflict'
    && row.details.sessionId === target.sessionId && row.details.tabId === target.tabId
    && row.details.terminalId === target.terminalId
}
async function showEmails(row: OpenAgentRow): Promise<void> {
  const { sessionId, tabId, terminalId } = row.details
  if (!sessionId || !read(detectionProject) || !isVisible() || read(savingPreference)) return
  const target = { sessionId, tabId, terminalId }
  if (!read(inventory)?.snapshot.rows.some((item) => matchesConflict(item, target))) return
  hideEmails()
  set(conflictView, { state: 'loading', target })
  await refreshAgents(true, target)
}

const PAGE_SIZE = 20
const POLL_MS = 5_000
const EVENT_DELAY_MS = 350
const MIN_REFRESH_GAP_MS = 2_000
let visibleAtom: ReadonlyAtom<boolean> | null = null
let wasVisible = true
let refreshTimer: ReturnType<typeof setTimeout> | null = null
let refreshDue = 0
let lastRefresh = -Infinity
let refreshPending = false
const isVisible = (): boolean => visibleAtom !== null && read(visibleAtom)

function cancelRefresh(): void {
  if (refreshTimer !== null) clearTimeout(refreshTimer)
  refreshTimer = null
  refreshPending = false
}

// Events can bring a poll forward, never postpone it. A slow read owns the
// next timer, so event bursts cost at most one follow-up and no parallel scans.
function scheduleRefresh(changed = true): void {
  if (!isVisible()) return
  if (inventoryController) { refreshPending ||= changed; return }
  const now = Date.now()
  const delay = changed
    ? Math.min(POLL_MS, Math.max(EVENT_DELAY_MS, MIN_REFRESH_GAP_MS - (now - lastRefresh)))
    : POLL_MS
  if (refreshTimer !== null && refreshDue <= now + delay) return
  cancelRefresh()
  refreshDue = now + delay
  refreshTimer = setTimeout(() => {
    refreshTimer = null
    void refreshAgents(true)
  }, delay)
}

function clearInventory(): void {
  hideEmails()
  cancelRefresh()
  inventoryController?.abort()
  inventoryController = null
  set(inventory, null)
  set(loadingAgents, false)
  set(agentError, false)
  set(agentPage, 0)
}

async function changeAutoDetect(enabled: boolean): Promise<void> {
  if (read(savingPreference)) return
  set(savingPreference, true)
  set(preferenceError, false)
  clearInventory()
  set(detectionProject, null)
  try {
    const result = await plugin.request('iam.auto-detect.set', enabled)
    if (!result.saved) set(preferenceError, true)
  } catch {
    set(preferenceError, true)
  } finally {
    set(savingPreference, false)
    if (isVisible()) await refreshAgents()
  }
}

async function refreshAgents(background = false, reveal?: ConflictTarget): Promise<void> {
  if (!isVisible() || read(savingPreference)) return
  cancelRefresh()
  inventoryController?.abort()
  const controller = new AbortController()
  inventoryController = controller
  let expected = read(detectionProject)
  const previous = background ? read(inventory) : null
  lastRefresh = Date.now()
  if (!previous) {
    hideEmails()
    set(inventory, null)
    set(loadingAgents, true)
    set(agentError, false)
  }
  try {
    const options = { signal: controller.signal, timeoutMs: 20_000 }
    const cancelled = () => controller.signal.aborted || !isVisible()
    if (!expected) {
      // An absent, malformed or unreadable setting never opts a project in.
      const enabled = await settings.get('autoDetectAccounts').catch(() => false)
      if (cancelled()) return
      set(autoDetect, enabled === true)
    }
    const scan = (projectId: string | null) => plugin.request('iam.agents.list', projectId
      ? { detectAccounts: true, expectedProjectId: projectId, ...(reveal && { revealConflict: reveal }) }
      : { detectAccounts: false }, options)
    let reply = await scan(expected)
    if (cancelled()) return
    // Discover the focused local project without profiles. The worker must
    // confirm that exact project again before doing any private reads.
    if (!expected && read(autoDetect) && !reply.error && reply.snapshot.state === 'ready' && reply.snapshot.projectId) {
      expected = reply.snapshot.projectId
      set(detectionProject, expected)
      reply = await scan(expected)
      if (cancelled()) return
    }
    // The reveal never becomes part of the inventory or subsequent poll requests.
    const { revealedConflict: pair, ...result } = reply
    if (expected && (result.error || result.snapshot.state !== 'ready'
      || result.snapshot.projectId !== expected || result.detection === 'unsupported')) {
      hideEmails()
      set(detectionProject, null)
      if (result.error === 'stale' || (result.snapshot.projectId && result.snapshot.projectId !== expected)) {
        set(inventory, null)
        set(agentPage, 0)
        refreshPending = true
        return
      }
    }
    // Compare the bounded JSON reply locally. Identical snapshots must not
    // rebuild the whole component tree or disturb an expanded details section.
    if (!previous || JSON.stringify(previous) !== JSON.stringify(result)) {
      if (!reveal) hideEmails()
      const sameProject = previous?.snapshot.projectId === result.snapshot.projectId
      const lastPage = Math.max(0, Math.ceil(result.snapshot.rows.length / PAGE_SIZE) - 1)
      set(agentPage, sameProject ? Math.min(read(agentPage), lastPage) : 0)
      set(inventory, result)
    }
    if (reveal && read(conflictView)?.state === 'loading') {
      const start = read(agentPage) * PAGE_SIZE
      const row = result.snapshot.rows.slice(start, start + PAGE_SIZE).find((item) => matchesConflict(item, reveal))
      if (!row) hideEmails()
      else {
        set(conflictView, pair && pair.key === row.key
          ? { state: 'shown', target: reveal, emails: pair }
          : { state: 'failed', target: reveal })
        hideTimer = setTimeout(hideEmails, 15_000)
      }
    }
  } catch {
    if (!controller.signal.aborted) {
      hideEmails()
      set(inventory, null)
      set(agentError, true)
      set(detectionProject, null)
    }
  } finally {
    if (inventoryController === controller) {
      inventoryController = null
      if (!previous) set(loadingAgents, false)
      scheduleRefresh(refreshPending)
    }
  }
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
  lastRefresh = -Infinity
  let receivedWorkspace = false
  let lastWorkspace: string | undefined
  ctx.subscriptions.push(plugin.on('iam.status.changed', (next) => {
    set(status, next)
    set(unavailable, false)
  }))
  ctx.subscriptions.push(plugin.on('iam.selection.invalidated', clearSelection))
  ctx.subscriptions.push(plugin.on('iam.policy.invalidated', invalidateProjectEditor))
  ctx.subscriptions.push(plugin.on('iam.agents.invalidated', ({ scope }) => {
    // The worker can invalidate focus before the panel sees workspace.changed.
    if (scope === 'workspace') { hideEmails(); return }
    if (scope === 'preference') set(detectionProject, null)
    clearInventory()
    scheduleRefresh()
  }))
  ctx.subscriptions.push(plugin.on('iam.agents.changed', () => scheduleRefresh()))
  ctx.subscriptions.push(on('workspace.changed', ({ context }) => {
    const workspaceId = context?.workspaceId
    // The initial subscription replays the current context. The worker
    // revalidates the focus at the end of the initial scan.
    const initial = !receivedWorkspace && !!inventoryController && !read(inventory) && !read(detectionProject)
    receivedWorkspace = true
    const sameWorkspace = !!workspaceId && lastWorkspace === workspaceId
    lastWorkspace = workspaceId
    if (initial) return
    if (sameWorkspace) {
      scheduleRefresh()
      return
    }
    set(currentProject, null)
    clearSelection()
    resetProjectEditor()
    if (read(autoDetect)) set(detectionProject, null)
    clearInventory()
    scheduleRefresh()
  }))
  void refresh()
  if (wasVisible) void refreshAgents()
  return () => {
    clearInventory()
    clearSelection()
    resetProjectEditor()
    set(detectionProject, null)
    visibleAtom = null
  }
}

export default function Panel() {
  const visible = isVisible()
  if (visible !== wasVisible) {
    wasVisible = visible
    const mounted = visibleAtom
    queueMicrotask(() => {
      if (mounted !== visibleAtom || !mounted) return
      if (!visible) {
        clearInventory()
        clearSelection()
        resetProjectEditor()
        set(detectionProject, null)
      } else void refreshAgents()
    })
  }
  if (!visible) return null
  const snapshot = read(status)
  const project = read(currentProject)
  const selection = read(selectionCheck)
  const agents = read(inventory)
  const view = read(conflictView)
  const page = read(agentPage)
  const unlinked = agents?.snapshot.unlinkedStatuses ?? 0
  const unlinkedMessage = unlinked === 1 ? '1 unlinked agent status is outside the terminal list.'
    : `${unlinked} unlinked agent statuses are outside the terminal list.`
  const rows = agents?.snapshot.rows.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE) ?? []
  const mark = env.theme.colorScheme === 'light'
    ? 'assets/brand/iam-icona-blanc.png' : 'assets/brand/iam-icona-negre.png'
  const mode = read(unavailable) ? undefined : snapshot?.mode
  const badge = read(unavailable) ? 'UNAVAILABLE' : mode === 'audit' ? 'AUDIT' : mode === 'enforce' ? 'ENFORCE'
    : mode === 'invalid' ? 'INVALID POLICY' : 'CHECKING'
  return (
    <Box padding="md">
      <Stack gap="md">
        <Row justify="between" align="center" gap="xs" wrap>
          <Row gap="xs" align="center">
            <Box width={32} height={32} shrink={false}>
              <Image src={mark} alt="Identity and Access Management for Orca" size="full" fit="contain" />
            </Box>
            <Stack gap="none" align="center">
              <Heading level={1}>IAM</Heading>
              <Button size="xs" variant="ghost" tooltip="How to update IAM" onPress={() => set(showUpdates, !read(showUpdates))}>{`v${VERSION}`}</Button>
            </Stack>
          </Row>
          <Row gap="xs" align="center" wrap>
            <Badge tone={mode === 'audit' ? 'warning' : mode === 'enforce' ? 'accent'
              : mode === 'invalid' || read(unavailable) ? 'danger' : 'neutral'}>{badge}</Badge>
            <Button variant="outline" size="xs" icon="settings" onPress={openProjectEditor}>Set up policies</Button>
          </Row>
        </Row>
        {read(showUpdates) && <Callout title="Update IAM">
          <Stack gap="xs">
            <Text size="sm">Catalog · Use Plugins → Updates, or choose “Update plugins automatically” in the Plugins menu (…).</Text>
            <Text size="sm">GitHub · For mugiwarafx/orca-iam, run the following command.</Text>
            <Text size="xs">orca plugin update mugiwarafx.iam</Text>
            <Text size="sm">Development folder · Orca reloads local file changes automatically.</Text>
            <Button size="xs" variant="ghost" onPress={() => set(showUpdates, false)}>Close update tips</Button>
          </Stack>
        </Callout>}
        <ProjectPolicyEditor />
        <Stack gap="sm">
          <Row justify="between" align="center" wrap>
            <Heading level={2}>{agents?.snapshot.state === 'ready'
              ? agents.snapshot.rows.length === 1 ? '1 agent' : `${agents.snapshot.rows.length} agents`
              : 'Project agents'}</Heading>
            <Button variant="ghost" size="sm" icon="refresh" disabled={read(loadingAgents)} onPress={() => refreshAgents()}>Refresh agents</Button>
          </Row>
          <Text muted size="sm">{agents?.snapshot.state === 'ready'
            ? `Current workspace: ${agents.snapshot.currentWorkspaceLabel}`
            : 'Focus a local project workspace to see its open agents.'}</Text>
          <Switch label="Auto-detect accounts" checked={read(autoDetect)} disabled={read(savingPreference)} onChange={changeAutoDetect} />
          {read(preferenceError) && <Text size="xs" tone="warning">Could not save the account detection setting.</Text>}
          {!read(autoDetect) && <Row gap="sm" align="center" wrap>
            <Button variant="outline" size="sm" icon="search" disabled={read(loadingAgents) || !agents?.snapshot.projectId} onPress={() => {
              const project = read(inventory)?.snapshot.projectId
              if (!project) return
              set(detectionProject, project)
              return refreshAgents()
            }}>{read(detectionProject) ? 'Recheck accounts' : 'Detect accounts'}</Button>
            {read(detectionProject) && <Button variant="ghost" size="sm" onPress={() => { set(detectionProject, null); return refreshAgents() }}>Stop detection</Button>}
          </Row>}
          <Text muted size="xs">{read(autoDetect)
            ? 'All local projects · Refreshes every 5s while visible.'
            : read(detectionProject) ? 'Checking accounts in this project while visible.'
              : 'Agents refresh every 5s while visible.'}</Text>
          {read(loadingAgents) && <Spinner label="Reading project agents" />}
          {read(agentError) || agents?.error ? (
            <Callout tone="warning" title="Agent list unavailable">The project or request changed, or the local source could not answer. Refresh the list.</Callout>
          ) : agents?.snapshot.rows.length ? (
            <Stack gap="sm">
              {rows.some((agent) => agent.account.state === 'profile-conflict') && (
                <Callout tone="warning" title="Check Claude accounts">
                  Orca found a different login in a saved profile. Check the flagged account before sending another message.
                </Callout>
              )}
              {rows.map((agent) => {
                const providerIcon = providerIconPath(agent.provider, env.theme.colorScheme)
                const evidence = agent.account.evidence === 'last-launch' ? 'Last launch'
                  : agent.account.evidence === 'system-profile-now' ? 'System profile now'
                  : agent.account.evidence === 'session-profile' ? 'Session profile' : null
                const flag = agents.observations[agent.key]
                const violation = flag?.outcome === 'violation'
                const conflict = agent.account.state === 'profile-conflict'
                const signInRequired = agent.account.state === 'sign-in-required'
                const detail = view && matchesConflict(agent, view.target) ? view : null
                const warn = agents.detection !== 'not-requested' && agent.account.state !== 'unsupported'
                  && (conflict || signInRequired || agent.account.state === 'unavailable' || !flag || flag.outcome === 'unknown')
                const systemDiffers = flag?.reason === 'system-profile-now-mismatch'
                return (
                  <Box key={agent.key} direction="row" gap="sm" align="center" padding="xs" background={violation ? 'danger' : agent.currentWorkspace ? 'muted' : 'none'} radius="sm">
                    <Box width={2} height={28} shrink={false} background={violation ? 'danger' : warn ? 'warning' : agent.state === 'working' ? 'accent' : 'muted'} />
                    <Box width={20} height={20} shrink={false} align="center" justify="center">{providerIcon ? <Image src={providerIcon} alt={agent.providerLabel} size="full" fit="contain" /> : <Text muted size="sm">?</Text>}</Box>
                    <Box direction="column" grow shrink gap="none">
                      <Text size="sm" weight="semibold" truncate>{agent.title}{agent.active === true ? ' · Active tab' : ''}</Text>
                      {violation && <Text size="xs" tone="danger" weight="semibold">Policy mismatch</Text>}
                      {systemDiffers && <Text size="xs" tone="warning" weight="semibold">System profile differs</Text>}
                      <Text size="xs" tone={warn ? 'warning' : 'neutral'} truncate>{agent.account.email
                        ? `${agent.account.email}${evidence ? ` · ${evidence}` : ''}`
                        : agents.detection === 'not-requested' ? `${agent.providerLabel} · Not checked`
                        : conflict ? 'Claude sign-in mismatch'
                        : signInRequired ? 'Claude sign-in required'
                        : agent.account.state === 'unsupported' ? `${agent.providerLabel} · No account detection` : 'Account unavailable'}</Text>
                      {conflict && agents.detection !== 'not-requested' && (
                        <Stack gap="xs">
                          {detail?.state === 'shown' && <Stack gap="none">
                            <Text muted size="xs">Saved profile</Text>
                            <Text size="xs">{detail.emails.savedEmail}</Text>
                            <Text muted size="xs">Sign-in reported by Orca</Text>
                            <Text size="xs">{detail.emails.loginEmail}</Text>
                            <Text muted size="xs">The account in use is unverified.</Text>
                          </Stack>}
                          {detail?.state === 'failed' && <Text tone="warning" size="xs">Could not verify both emails. Try again.</Text>}
                          <Row>
                            <Button size="xs" variant="outline" disabled={detail?.state === 'loading'}
                              tooltip={detail?.state === 'shown' ? 'Hide both emails' : 'Show the two profile emails for 15 seconds'}
                              onPress={() => detail?.state === 'shown' ? hideEmails() : showEmails(agent)}>
                              {detail?.state === 'shown' ? 'Hide emails' : detail?.state === 'loading' ? 'Checking…' : 'Show emails'}
                            </Button>
                          </Row>
                        </Stack>
                      )}
                    </Box>
                  </Box>
                )
              })}
              {agents.snapshot.rows.length > PAGE_SIZE && <Row justify="between" align="center">
                <Button variant="ghost" size="sm" disabled={page === 0} onPress={() => { hideEmails(); set(agentPage, page - 1) }}>Previous agents</Button>
                <Text muted size="xs">{page * PAGE_SIZE + 1}–{Math.min((page + 1) * PAGE_SIZE, agents.snapshot.rows.length)} of {agents.snapshot.rows.length}</Text>
                <Button variant="ghost" size="sm" disabled={(page + 1) * PAGE_SIZE >= agents.snapshot.rows.length} onPress={() => { hideEmails(); set(agentPage, page + 1) }}>Next agents</Button>
              </Row>}
              <Collapsible title="Agent details">
                <Stack gap="md">
                  <Text muted size="sm">Account labels describe local observations, not live authentication proof. Highlighted rows belong to the current workspace; an exact active tab may be unavailable.</Text>
                  {unlinked > 0 && <Text muted size="sm">{unlinkedMessage}</Text>}
                  {rows.map((agent) => <Stack key={agent.key} gap="xs">
                    <Text weight="medium">{agent.title}</Text>
                    <Text size="sm">{agent.account.state === 'profile-conflict'
                      ? 'The account in use is unverified.'
                      : agent.account.state === 'sign-in-required' ? 'Sign in to the original Claude profile in Orca before continuing.'
                      : `Email: ${agent.account.email ?? 'Unavailable'}`}</Text>
                    <Text muted size="sm">Evidence: {agent.account.state === 'profile-conflict' ? 'Saved profile and login differ'
                      : agent.account.evidence === 'last-launch' ? 'Last launch'
                      : agent.account.evidence === 'system-profile-now' ? 'System profile now'
                      : agent.account.evidence === 'session-profile' ? 'Session profile' : 'Not detected'}</Text>
                    {agents.observations[agent.key]?.reason === 'system-profile-now-mismatch' && <Text tone="warning" size="sm">The current system profile differs from this project's account rule. It describes today's local profile, not the launch account or live authentication.</Text>}
                    <KeyValue items={[
                      { label: 'Provider', value: agent.providerLabel },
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
              <EmptyState title="No open agents found" description="Open an agent in this local project. Some hosts may not expose native chat tabs." />
              {unlinked > 0 && <Collapsible title="Agent details">
                <Text muted size="sm">{unlinkedMessage}</Text>
              </Collapsible>}
            </Stack>
          ) : null}
          {agents?.snapshot.partial && <Text tone="warning" size="sm">This is a partial project snapshot. Some workspaces or metadata sources could not be read.</Text>}
          {!!agents?.omittedRows && <Text tone="warning" size="sm">{agents.omittedRows} more agents omitted to keep the response within its size limit.</Text>}
          {agents?.detection === 'partial' && <Text tone="warning" size="sm">Some accounts could not be detected. Unavailable identities stay unknown.</Text>}
          {agents?.detection === 'unsupported' && <Text tone="warning" size="sm">Account detection is unavailable on this host.</Text>}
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
