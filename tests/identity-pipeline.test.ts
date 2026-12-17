import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runAccountList, type IdentityReader } from '../src/host/orca-account-cli'
import { createWorker } from '../src/worker'

test('a real synthetic CLI selection can match policy but never supply launch proof', async () => {
  const root = mkdtempSync(fileURLToPath(new URL('./.identity-pipeline-', import.meta.url)))
  const profile = join(root, 'empty fixture profile')
  const executable = join(root, 'fake orca')
  const privateMarker = 'IAM_PIPELINE_SYNTHETIC_PRIVATE_8bd9'
  const accountId = 'pipeline-managed-fixture'
  const email = 'pipeline-member@example.invalid'
  const projectId = 'pipeline-project-fixture'
  const workspaceId = 'identity:pipeline-workspace-fixture'
  mkdirSync(profile)
  const envelope = {
    id: 'pipeline-request', ok: true, _meta: { runtimeId: 'pipeline-runtime' },
    result: {
      activeAccountId: accountId,
      accounts: [{
        id: accountId, email, authMethod: 'subscription-oauth',
        createdAt: 1, updatedAt: 2, lastAuthenticatedAt: 3,
        home: `/synthetic-private/${privateMarker}`
      }]
    }
  }
  const quote = (value: string): string => "'" + value.replace(/'/g, "'\\''") + "'"
  writeFileSync(executable, `#!/bin/sh\nprintf '%s' ${quote(privateMarker)} >&2\nprintf '%s' ${quote(JSON.stringify(envelope))}\n`)
  chmodSync(executable, 0o755)
  try {
    for (const mode of ['audit', 'enforce'] as const) {
      let queries = 0
      const reader: IdentityReader = async (provider, options) => {
        queries += 1
        return runAccountList(provider, {
          executable, cwd: root,
          env: { ORCA_USER_DATA_PATH: profile, HOME: root, OPENAI_API_KEY: privateMarker }
        }, options?.signal)
      }
      const host = mockHost({
        settings: { policy: JSON.stringify({
          version: 1, mode, projects: [{ projectId, providers: [
            { provider: 'claude', accounts: [{ accountId }] }
          ] }]
        }) },
        results: {
          'workspace.readContext': { workspaceId, branch: '', displayName: 'Synthetic workspace', terminals: [] },
          'workspace.list': { workspaces: [{
            id: workspaceId, kind: 'worktree', name: 'Synthetic workspace',
            projectId, project: 'Synthetic project', path: root, branch: '', hostId: 'local'
          }], truncated: false }
        }
      })
      const worker = await mountWorker({ default: createWorker(reader) }, { host })
      try {
        await worker.request('iam.status')
        assert.equal(queries, 0)
        const result = await worker.request('iam.selection.check', { provider: 'claude' }, { panel: 'status' })
        assert.equal(result.state, 'checked')
        if (result.state === 'checked') {
          assert.equal(result.selection.accountId, accountId)
          assert.equal(result.selection.email, email)
          assert.equal(result.comparison.outcome, 'match')
        }
        assert.equal(queries, 1)
        const event = { agent: 'claude', workspaceId, workspaceKind: 'worktree' as const, command: 'claude', env: {} }
        const launch = await worker.hooks.fire('agent.launch.before', event)
        assert.equal(launch.kind, mode === 'audit' ? 'continue' : 'deny')
        const status = await worker.request('iam.status')
        assert.deepEqual(status.latest, {
          effect: mode === 'audit' ? 'would-deny' : 'deny', reason: 'identity-unverified'
        })
        assert.equal(queries, 1)
        const feedback = JSON.stringify([
          status, launch, worker.posts, worker.logs, worker.host.callsOf('statusBar.update')
        ])
        for (const value of [privateMarker, accountId, email, root]) {
          assert.equal(feedback.includes(value), false)
        }
        assert.equal(JSON.stringify(result).includes(privateMarker), false)
        assert.deepEqual(worker.refusals, [])
      } finally { await worker.deactivate() }
    }
  } finally { rmSync(root, { recursive: true, force: true }) }
})
