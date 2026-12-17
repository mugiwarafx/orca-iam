import { createHash, randomUUID } from 'node:crypto'
import type { OrcaWorkerApi, PanelRequestContext } from 'orca/worker'
import { parsePolicyJson } from './core/policy'
import { parseProjectProvidersJson, projectProvidersJson, upsertProjectPolicy } from './core/policy-editor'
import type { ProjectPolicySave, ProjectPolicyValidation, ProjectPolicyView } from './protocol'

const hash = (value: string): string => createHash('sha256').update(value).digest('hex')
type Revision = { focus: number; policy: number }
type Draft = {
  panel: string; workspace: string; project: string; hash: string; version: string
  expires: number; revision: Revision; validation?: { token: string; hash: string; expires: number }
}
class EditorFailure extends Error {
  constructor(readonly state: 'unknown' | 'invalid-policy' | 'stale' | 'invalid') { super('Project policy unavailable') }
}

export function registerProjectPolicyEditor(orca: OrcaWorkerApi, revision: () => Revision): () => void {
  let draft: Draft | null = null
  let busy = false
  const invalidate = (): void => {
    draft = null
    try { orca.panels.post('iam.policy.invalidated', {}) } catch { /* No open panel. */ }
  }
  const allowed = (caller: PanelRequestContext): boolean => caller.panel.surface === 'panel'
    && caller.panel.contributionId === 'status' && !caller.signal.aborted
  const equalRevision = (a: Revision, b: Revision): boolean => a.focus === b.focus && a.policy === b.policy
  async function scope(caller: PanelRequestContext) {
    const before = revision()
    const context = await orca.host.call('workspace.readContext')
    const list = await orca.host.call('workspace.list')
    const rows = list.workspaces.filter((row) => row.id === context?.workspaceId)
    const row = rows[0]
    if (!context?.workspaceId || list.truncated || rows.length !== 1 || !row?.projectId || row.hostId !== 'local'
      || new Set(list.workspaces.map((item) => item.id)).size !== list.workspaces.length) throw new EditorFailure('unknown')
    const text = await orca.settings.get('policy')
    let policy
    try {
      if (typeof text !== 'string') throw new Error('Invalid IAM policy')
      policy = parsePolicyJson(text)
    } catch { throw new EditorFailure('invalid-policy') }
    const after = await orca.host.call('workspace.readContext')
    if (after?.workspaceId !== context.workspaceId || !equalRevision(before, revision()) || caller.signal.aborted) throw new EditorFailure('stale')
    const name = row.project || row.name
    const projectName = typeof name === 'string' && name.length > 0 && name.length <= 200
      && !/[\u0000-\u001f\u007f-\u009f]/.test(name) ? name : 'Current project'
    return { workspace: context.workspaceId, project: row.projectId, text: text as string, policy, projectName, revision: before }
  }
  function inputFields(input: unknown, keys: string[]): Record<string, string> | null {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null
    const fields = Object.getOwnPropertyDescriptors(input)
    if (Reflect.ownKeys(fields).length !== keys.length) return null
    const values: Record<string, string> = {}
    for (const key of keys) {
      const field = fields[key]
      if (!field?.enumerable || !('value' in field) || typeof field.value !== 'string'
        || field.value.length > (key === 'providersJson' ? 10_000 : 128)) return null
      values[key] = field.value
    }
    return values
  }
  function matches(current: Awaited<ReturnType<typeof scope>>, caller: PanelRequestContext, version: string): boolean {
    return !!draft && draft.panel === caller.panel.id && draft.version === version && draft.expires > Date.now()
      && draft.workspace === current.workspace && draft.project === current.project && draft.hash === hash(current.text)
      && equalRevision(draft.revision, current.revision)
  }
  orca.panels.handle('iam.policy.read', async (_input, caller): Promise<ProjectPolicyView> => {
    if ((_input !== undefined && _input !== null) || !allowed(caller)) return { state: 'unknown' }
    if (busy) return { state: 'busy' }
    busy = true
    try {
      const current = await scope(caller)
      draft = { panel: caller.panel.id, workspace: current.workspace, project: current.project,
        hash: hash(current.text), version: randomUUID(), expires: Date.now() + 300_000, revision: current.revision }
      return { state: 'ready', projectName: current.projectName, mode: current.policy.mode,
        ...projectProvidersJson(current.policy, current.project), version: draft.version }
    } catch (error) {
      draft = null
      return { state: error instanceof EditorFailure && error.state !== 'invalid' ? error.state : 'unavailable' }
    } finally { busy = false }
  })
  orca.panels.handle('iam.policy.validate', async (input, caller): Promise<ProjectPolicyValidation> => {
    const values = inputFields(input, ['version', 'providersJson'])
    if (!allowed(caller) || !values) return { state: 'invalid' }
    if (busy) return { state: 'busy' }
    busy = true
    try {
      const current = await scope(caller)
      if (!matches(current, caller, values.version!)) return { state: 'stale' }
      upsertProjectPolicy(current.policy, current.project, parseProjectProvidersJson(values.providersJson!))
      const token = randomUUID()
      draft!.validation = { token, hash: hash(values.providersJson!), expires: Date.now() + 60_000 }
      return { state: 'valid', validationToken: token }
    } catch (error) {
      return { state: error instanceof EditorFailure && error.state === 'stale' ? 'stale' : 'invalid' }
    } finally { busy = false }
  })
  orca.panels.handle('iam.policy.save', async (input, caller): Promise<ProjectPolicySave> => {
    const values = inputFields(input, ['version', 'providersJson', 'validationToken'])
    if (!allowed(caller) || !values) return { state: 'invalid' }
    if (busy) return { state: 'busy' }
    busy = true
    try {
      const current = await scope(caller)
      const validation = draft?.validation
      if (!matches(current, caller, values.version!) || !validation || validation.expires <= Date.now()
        || validation.token !== values.validationToken || validation.hash !== hash(values.providersJson!)) return { state: 'stale' }
      const next = upsertProjectPolicy(current.policy, current.project, parseProjectProvidersJson(values.providersJson!))
      const final = await scope(caller)
      if (current.text !== final.text || !matches(final, caller, values.version!) || caller.signal.aborted) return { state: 'stale' }
      // SettingsApi has no compare-and-set. All detected changes refuse before this final write.
      draft = null
      await orca.settings.set('policy', JSON.stringify(next))
      return { state: 'saved' }
    } catch (error) {
      return { state: error instanceof EditorFailure && error.state === 'stale' ? 'stale' : 'unavailable' }
    } finally { busy = false }
  })
  return invalidate
}
