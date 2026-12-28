import { defineCheck } from 'orca/testing'
import { emptyAgents, nineAgents, mixedProviders, nativeConflict } from './panel.fixtures.ts'

const auditPolicy = JSON.stringify({ version: 1, mode: 'audit', projects: [] })
const enforcePolicy = JSON.stringify({
  version: 1, mode: 'enforce',
  projects: [{ projectId: 'repo-fixture-a', providers: [{ provider: 'codex', accounts: 'any' }] }]
})
const systemProfileWarning = nineAgents()
systemProfileWarning.snapshot = { ...systemProfileWarning.snapshot, unlinkedStatuses: 2 }
systemProfileWarning.observations = { ...systemProfileWarning.observations,
  'agent-9': { outcome: 'unknown', reason: 'system-profile-now-mismatch' } }

export default defineCheck({
  audit: { theme: 'dark', settings: { policy: auditPolicy }, requests: { 'iam.agents.list': emptyAgents } },
  auditLight: { theme: 'light', settings: { policy: auditPolicy }, requests: { 'iam.agents.list': emptyAgents } },
  enforce: { settings: { policy: enforcePolicy }, requests: { 'iam.agents.list': emptyAgents } },
  invalid: { settings: { policy: 'invalid-fixture-policy' }, requests: { 'iam.agents.list': emptyAgents } },
  'native-conflict': { theme: 'dark', settings: { policy: auditPolicy, autoDetectAccounts: true }, requests: { 'iam.agents.list': nativeConflict() } },
  'project-icons-dark': { theme: 'dark', settings: { policy: auditPolicy, autoDetectAccounts: true }, requests: { 'iam.agents.list': mixedProviders() } },
  'project-icons-light': { theme: 'light', settings: { policy: auditPolicy, autoDetectAccounts: true }, requests: { 'iam.agents.list': mixedProviders() } },
  'project-dark': { theme: 'dark', settings: { policy: auditPolicy }, requests: { 'iam.agents.list': nineAgents() } },
  'project-light': { theme: 'light', settings: { policy: auditPolicy }, requests: { 'iam.agents.list': nineAgents() } },
  'system-profile-warning': { theme: 'dark', settings: { policy: auditPolicy }, requests: { 'iam.agents.list': systemProfileWarning } }
})
