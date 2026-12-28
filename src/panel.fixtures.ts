import type { AgentInventory } from './protocol'

export const emptyAgents: AgentInventory = {
  snapshot: { state: 'unknown', projectId: null, currentWorkspaceLabel: 'Current workspace', rows: [], partial: false, reason: 'scope-unknown' },
  detection: 'not-requested', native: 'unsupported', error: null, observations: {}, omittedRows: 0
}

export const nineAgents = (): AgentInventory => {
  const titles = ['Review project notes', 'Update build checks', 'Check access rules', 'Prepare the next release',
    'Review interface copy', 'Inspect test coverage', 'Organize issue notes', 'Check dependency updates', 'Draft the release summary']
  const rows: AgentInventory['snapshot']['rows'] = titles.map((title, index) => ({
    key: `agent-${index + 1}`, title, provider: index === 8 ? 'codex' : 'claude',
    providerLabel: index === 8 ? 'Codex' : 'Claude', surface: index === 8 ? 'native' : 'terminal',
    state: index === 0 ? 'working' : 'waiting', workspaceLabel: 'Example project', currentWorkspace: true, active: null,
    account: index === 7 ? { state: 'unavailable', email: null, evidence: null }
      : { state: 'detected', email: index === 2 ? 'other@example.invalid' : 'developer@example.invalid',
        evidence: index === 8 ? 'system-profile-now' : 'session-profile' },
    details: { terminalId: index === 8 ? null : `fixture-terminal-${index + 1}`, sessionId: `fixture-session-${index + 1}`,
      tabId: index === 8 ? 'fixture-native-tab' : null, accountId: index === 8 ? null : 'fixture-account' }
  }))
  return {
    snapshot: { state: 'ready', projectId: 'repo-fixture-project', currentWorkspaceLabel: 'Example project', rows, partial: false, reason: 'ready' },
    detection: 'ready', native: 'ready', error: null, omittedRows: 0,
    observations: Object.fromEntries(rows.map((row, index): [string, AgentInventory['observations'][string]] => [row.key,
      index === 2 ? { outcome: 'violation', reason: 'observed-account-mismatch' }
        : index === 7 ? { outcome: 'unknown', reason: 'account-unavailable' }
        : index === 8 ? { outcome: 'unknown', reason: 'system-profile-now-match' }
        : { outcome: 'observed-match', reason: 'observed-profile-match' }
    ]))
  }
}

export const nativeConflict = (): AgentInventory => {
  const data = nineAgents()
  const first = data.snapshot.rows[0]!
  return {
    ...data, observations: { [first.key]: { outcome: 'unknown', reason: 'account-unavailable' } },
    snapshot: { ...data.snapshot, rows: [{
      ...first, surface: 'native', account: { state: 'profile-conflict', email: null, evidence: null },
      details: { ...first.details, tabId: 'fixture-native-tab', terminalId: null, accountId: null }
    }] }
  }
}

export const mixedProviders = (): AgentInventory => {
  const inventory = nineAgents()
  const providers = [
    ['codex', 'Codex'], ['claude', 'Claude'], ['antigravity', 'Antigravity'],
    ['gemini', 'Gemini'], ['cursor', 'Cursor'], ['opencode', 'OpenCode'],
    ['copilot', 'GitHub Copilot'], ['amp', 'Amp'], ['droid', 'Droid']
  ] as const
  inventory.snapshot = { ...inventory.snapshot, rows: inventory.snapshot.rows.map((row, i) => {
    const [provider, providerLabel] = providers[i]!
    return { ...row, provider, providerLabel, surface: i === 0 ? 'native' : 'terminal',
      account: i < 2 ? { state: 'detected', evidence: i ? 'session-profile' : 'last-launch', email: 'alex@example.com' }
        : { state: 'unsupported', evidence: null, email: null },
      details: { ...row.details, accountId: i < 2 ? 'fixture-account' : null } }
  }) }
  inventory.observations = Object.fromEntries(inventory.snapshot.rows.map(row =>
    [row.key, { outcome: 'unrestricted', reason: 'no-rules' } as const]))
  return inventory
}
