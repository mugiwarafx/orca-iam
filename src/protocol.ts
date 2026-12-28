import type { IdentityProvider, SelectedIdentity, SelectionComparison } from './core/identity'
import type { ConflictTarget, OpenAgentSnapshot, compareAgentObservation, revealConflict } from './core/agents'

// Shared status contains only fixed diagnostics and counts. Account selectors are
// returned solely to the requesting panel by the explicit private selection check.
export type PolicyMode = 'audit' | 'enforce' | 'invalid'

export type SafeDecision = {
  effect: 'allow' | 'deny' | 'would-deny'
  reason: string
}

export type IamStatus = {
  mode: PolicyMode
  projectRules: number
  configuration: 'valid' | 'invalid'
  latest: SafeDecision | null
}

export type CurrentProject = {
  projectId: string | null
  diagnostic: 'ready' | 'no-workspace' | 'unresolved' | 'unavailable'
}

export type SelectionCheck =
  | {
    state: 'checked'
    projectId: string
    provider: IdentityProvider
    selection: SelectedIdentity
    comparison: SelectionComparison
  }
  | {
    state: 'invalid-request' | 'unsupported' | 'unavailable' | 'invalid-policy' | 'stale'
    provider: IdentityProvider | null
  }

export type AgentInventory = {
  snapshot: OpenAgentSnapshot
  detection: 'not-requested' | 'ready' | 'partial' | 'unsupported'
  native: 'ready' | 'unsupported' | 'unavailable'
  error: 'invalid-request' | 'stale' | 'unavailable' | null
  observations: Readonly<Record<string, ReturnType<typeof compareAgentObservation>>>
  omittedRows: number
}

export type AgentInventoryReply = AgentInventory & { revealedConflict?: ReturnType<typeof revealConflict> }

export type ProjectPolicyView = {
  state: 'ready'
  projectName: string
  mode: 'audit' | 'enforce'
  configured: boolean
  providersJson: string
  version: string
} | { state: 'unknown' | 'invalid-policy' | 'stale' | 'busy' | 'unavailable' }
export type ProjectPolicyValidation = { state: 'valid'; validationToken: string }
  | { state: 'invalid' | 'stale' | 'busy' | 'unavailable' }
export type ProjectPolicySave = { state: 'saved' | 'invalid' | 'stale' | 'busy' | 'unavailable' }

declare module 'orca' {
  interface PluginRequests {
    'iam.status': { input: undefined; output: IamStatus }
    'iam.current-project': { input: undefined; output: CurrentProject }
    'iam.selection.check': { input: { provider: IdentityProvider }; output: SelectionCheck }
    'iam.auto-detect.set': { input: boolean; output: { saved: boolean } }
    'iam.agents.list': {
      input: { detectAccounts: boolean; expectedProjectId?: string; revealConflict?: ConflictTarget }
      output: AgentInventoryReply
    }
    'iam.policy.read': { input: undefined; output: ProjectPolicyView }
    'iam.policy.validate': { input: { version: string; providersJson: string }; output: ProjectPolicyValidation }
    'iam.policy.save': { input: { version: string; providersJson: string; validationToken: string }; output: ProjectPolicySave }
  }

  interface PluginPanelEvents {
    'iam.status.changed': IamStatus
    'iam.selection.invalidated': Record<string, never>
    'iam.agents.invalidated': { scope: 'workspace' | 'policy' | 'preference' }
    'iam.agents.changed': Record<string, never>
    'iam.policy.invalidated': Record<string, never>
  }
}
