import { spawn } from 'node:child_process'
import { access, lstat, realpath } from 'node:fs/promises'
import { constants } from 'node:fs'
import { isAbsolute, join, normalize } from 'node:path'
import type { NativeMetadataRow } from '../core/agents.ts'
import type { AccountRoster } from '../core/identity.ts'

export type NativeWorkspaceTarget = Readonly<{
  workspaceId: string
  projectId: string | null
  path: string
  kind: 'worktree' | 'folder'
}>
export type NativeMetadataOptions = Readonly<{
  includeAccounts?: boolean
  rosters?: readonly AccountRoster[]
  signal?: AbortSignal
}>
export type NativeMetadataResult =
  | { state: 'ok'; rows: NativeMetadataRow[]; truncated: boolean }
  | { state: 'unsupported' | 'unavailable'; reason: 'unsupported-host' | 'unavailable' | 'cancelled' | 'timeout' | 'output-limit' }
export type NativeMetadataReader = (
  targets: readonly NativeWorkspaceTarget[], options?: NativeMetadataOptions
) => Promise<NativeMetadataResult>

const MAX_ROWS = 200
const MAX_BYTES = 512 * 1024
const DEADLINE_MS = 3_000
const SQLITE = '/usr/bin/sqlite3'
const safePath = (value: unknown): value is string => typeof value === 'string'
  && value.length > 0 && value.length <= 4096 && isAbsolute(value)
  && normalize(value) === value && !/[\u0000-\u001f\u007f]/.test(value)
const id = (value: unknown, maximum = 1024): value is string => typeof value === 'string'
  && value.length > 0 && value.length <= maximum && !/[^!-~]/.test(value)
const workspaceId = (value: unknown): value is string => typeof value === 'string'
  && value.length > 0 && value.length <= 8192 && !/[\u0000-\u001f\u007f]/.test(value)
const managedId = (value: unknown): value is string => id(value, 256) && /^[A-Za-z0-9_-]+$/.test(value)
const positive = (value: unknown): value is number => typeof value === 'number'
  && Number.isSafeInteger(value) && value > 0
const sqlText = (value: string): string => "'" + value.replace(/'/g, "''") + "'"
const unknownAccount = (): NativeMetadataRow['account'] => ({
  kind: 'unknown', accountId: null, evidence: 'none', owner: 'unknown'
})

function scopes(targets: readonly NativeWorkspaceTarget[]): Map<string, NativeWorkspaceTarget> | null {
  if (!Array.isArray(targets) || targets.length > MAX_ROWS) return null
  const result = new Map<string, NativeWorkspaceTarget>()
  const publicIds = new Set<string>()
  for (const target of targets) {
    if (!target || !workspaceId(target.workspaceId) || publicIds.has(target.workspaceId)
      || !safePath(target.path) || (target.kind !== 'worktree' && target.kind !== 'folder')) return null
    publicIds.add(target.workspaceId)
    let raw: string
    if (target.projectId !== null) {
      if (!id(target.projectId, 256)) return null
      raw = `${target.projectId}::${target.path}`
    } else if (target.kind === 'folder' && target.workspaceId.startsWith('folder:')) {
      raw = target.workspaceId
    } else return null
    if (result.has(raw)) return null
    result.set(raw, target)
  }
  return result
}

type Projected = Record<string, unknown>
const baseFields: Record<string, string> = {
  recordId: '$.sessionId', schema: '$.schemaVersion', provider: '$.provider',
  title: '$.conversationName', rawWorkspace: '$.location.workspaceId',
  host: '$.location.executionHostId', distro: '$.location.wslDistro',
  workspaceKind: '$.location.workspaceKind'
}
const accountFields: Record<string, string> = {
  leaseId: '$.lease.sessionId', runtime: '$.lease.runtimeKind', fence: '$.lease.runtimeFence',
  claim: '$.lease.claimStatus', unreconciled: '$.lease.unreconciled',
  ownerHost: '$.lease.ownerProcess.hostId',
  launchFence: '$.launchedAccount.fence', launchRoute: '$.launchedAccount.route',
  launchId: '$.launchedAccount.accountId', launchVariable: '$.launchedAccount.accountHome.variable',
  launchPath: '$.launchedAccount.accountHome.path',
  acquiredVersion: '$.acquiredAccount.version', acquiredHost: '$.acquiredAccount.hostId',
  acquiredSession: '$.acquiredAccount.sessionId',
  acquiredFence: '$.acquiredAccount.fence', acquiredThrough: '$.acquiredAccount.observedThroughFence',
  recipeRoute: '$.acquiredAccount.recipe.route',
  recipeId: '$.acquiredAccount.recipe.accountId', recipeHome: '$.acquiredAccount.recipe.home',
  recipeConfig: '$.acquiredAccount.recipe.configDir'
}

function shape(path: string, keys: readonly string[]): string {
  const literal = sqlText(path)
  return `(json_type(j,${literal})='object'
    AND (SELECT count(*) FROM json_each(j,${literal}))=${keys.length}
    AND (SELECT count(DISTINCT key) FROM json_each(j,${literal}))=${keys.length}
    AND NOT EXISTS (SELECT 1 FROM json_each(j,${literal}) WHERE key NOT IN (${keys.map(sqlText).join(',')})))`
}

/** Fixed scalar projection. No transcript/journal table or raw record is returned. */
function query(scope: ReadonlyMap<string, NativeWorkspaceTarget>, includeAccounts: boolean): string {
  const fields = { ...baseFields, ...(includeAccounts ? accountFields : {}) }
  const columns = Object.entries(fields).map(([name, path]) =>
    `CASE WHEN length(json_extract(j,${sqlText(path)}))<=8192 THEN json_extract(j,${sqlText(path)}) ELSE NULL END AS ${name}`)
  if (includeAccounts) {
    const tokenValid = (path: string): string => `(json_type(j,${sqlText(path)})='text' AND length(CAST(json_extract(j,${sqlText(path)}) AS BLOB)) BETWEEN 1 AND 512)`
    columns.push(`${tokenValid('$.lease.ownerProcess.spawnToken')} AS ownerValid`)
    columns.push(`${tokenValid('$.acquiredAccount.spawnToken')} AS acquiredTokenValid`)
    columns.push(`${tokenValid('$.acquiredAccount.generation')} AS acquiredGenerationValid`)
    columns.push("(json_type(j,'$.acquiredAccount.context')='null' OR (json_type(j,'$.acquiredAccount.context')='text' AND length(CAST(json_extract(j,'$.acquiredAccount.context') AS BLOB)) BETWEEN 1 AND 512)) AS acquiredContextValid")
    // SQLite 3.43 truncates json_extract() strings at an embedded NUL. Keep the
    // two scope separators and any token suffixes encoded for exact comparisons.
    columns.push("((j -> '$.acquiredAccount.scope')=json_quote('local'||char(0)||char(0)||json_extract(j,'$.location.workspaceId'))) AS acquiredScopeMatches")
    columns.push("((j -> '$.acquiredAccount.spawnToken')=(j -> '$.lease.ownerProcess.spawnToken')) AS tokensMatch")
    columns.push("json_type(j,'$.acquiredAccount') IS NOT NULL AS acquiredPresent")
    columns.push(`${shape('$.acquiredAccount', ['version', 'hostId', 'sessionId', 'scope', 'context', 'fence', 'observedThroughFence', 'generation', 'spawnToken', 'recipe'])} AS acquiredShape`)
    columns.push(`CASE json_extract(j,'$.acquiredAccount.recipe.route')
      WHEN 'managed' THEN ${shape('$.acquiredAccount.recipe', ['route', 'accountId', 'home'])}
      WHEN 'system' THEN ${shape('$.acquiredAccount.recipe', ['route', 'home', 'configDir'])}
      ELSE 0 END AS recipeShape`)
  }
  return `WITH records AS (
    SELECT session_id, CASE WHEN json_valid(record_json) THEN record_json ELSE '{}' END AS j
    FROM agent_session_records
  )
  SELECT t.tab_id AS tabId, r.session_id AS sessionId, ${columns.join(',\n')}
  FROM agent_session_tabs AS t JOIN records AS r ON r.session_id=t.session_id
  WHERE (SELECT count(*) FROM sqlite_schema WHERE type='table' AND name IN ('agent_session_tabs','agent_session_records'))=2
    AND json_extract(j,'$.location.executionHostId')='local'
    AND json_type(j,'$.location.wslDistro')='null'
    AND (j -> '$.location.workspaceId')=json_quote(json_extract(j,'$.location.workspaceId'))
    AND json_extract(j,'$.location.workspaceId') IN (${[...scope.keys()].map(sqlText).join(',')})
    AND NOT EXISTS (SELECT 1 FROM json_tree(j) WHERE key IS NOT NULL GROUP BY parent,key HAVING count(*)>1)
  ORDER BY t.position,t.tab_id LIMIT ${MAX_ROWS + 1};`
}

function accountFor(row: Projected, profile: string, home: string | undefined, rosters: readonly AccountRoster[]): NativeMetadataRow['account'] {
  const provider = row.provider
  if ((provider !== 'claude' && provider !== 'codex') || row.leaseId !== row.sessionId
    || row.runtime !== 'native' || !positive(row.fence) || row.unreconciled !== 0
    || !['reserved', 'live', 'conflicted', 'released'].includes(String(row.claim))) return unknownAccount()
  const live = row.claim === 'live' && row.ownerHost === 'local' && row.ownerValid === 1
  if (row.claim === 'live' && !live) return unknownAccount()
  if (provider === 'claude' && row.acquiredPresent === 1) {
    if (row.acquiredShape !== 1 || row.recipeShape !== 1 || row.acquiredVersion !== 1
      || row.acquiredHost !== 'local' || row.acquiredSession !== row.sessionId
      || row.acquiredScopeMatches !== 1
      || row.acquiredThrough !== row.fence || !positive(row.acquiredFence)
      || row.acquiredFence > row.fence || row.acquiredGenerationValid !== 1 || row.acquiredTokenValid !== 1
      || row.acquiredContextValid !== 1
      || !safePath(row.recipeHome)
      || (live && (row.acquiredFence !== row.fence || row.tokensMatch !== 1))) return unknownAccount()
    if (row.recipeRoute === 'managed' && managedId(row.recipeId)) {
      return { kind: 'managed', accountId: row.recipeId, evidence: 'acquired-receipt', owner: live ? 'live' : 'saved' }
    }
    if (row.recipeRoute === 'system' && (row.recipeConfig === null || safePath(row.recipeConfig))) {
      return { kind: 'system', accountId: null, evidence: 'acquired-receipt', owner: live ? 'live' : 'saved' }
    }
    return unknownAccount()
  }
  if (!positive(row.launchFence) || row.launchFence > row.fence
    || ![null, 'managed', 'system'].includes(row.launchRoute as null | string)) return unknownAccount()
  const owner = live && row.launchFence === row.fence ? 'live' : 'saved'
  if (managedId(row.launchId) && row.launchRoute !== 'system') {
    return { kind: 'managed', accountId: row.launchId, evidence: 'launch-record', owner }
  }
  if (row.launchId !== null || !safePath(row.launchPath)
    || row.launchVariable !== (provider === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME')) return unknownAccount()
  if (home && row.launchPath === join(home, provider === 'claude' ? '.claude' : '.codex') && row.launchRoute !== 'managed') {
    return { kind: 'system', accountId: null, evidence: 'launch-record', owner }
  }
  const roster = rosters.find((value) => value.provider === provider && value.state === 'ready')
  if (!roster || row.launchRoute === 'system') return unknownAccount()
  const matches = Object.keys(roster.byAccountId).filter((accountId) => {
    if (!managedId(accountId)) return false
    return roster.managedHomes.some((candidate) => candidate.accountId === accountId && candidate.home === row.launchPath)
      || row.launchPath === join(profile, provider === 'claude' ? 'claude-profiles' : 'codex-accounts', accountId, 'home')
  })
  // A mismatched profile is deliberately absent from byAccountId. For a
  // home-only Claude launch accept just its exact, unique reported folder.
  if (provider === 'claude') {
    for (const entry of roster.managedHomes) {
      if (entry.loginMismatch && entry.home === row.launchPath && managedId(entry.accountId)) matches.push(entry.accountId)
    }
  }
  return matches.length === 1
    ? { kind: 'managed', accountId: matches[0]!, evidence: 'launch-record', owner }
    : unknownAccount()
}

function project(raw: unknown, scope: ReadonlyMap<string, NativeWorkspaceTarget>, profile: string, home: string | undefined, options: NativeMetadataOptions): NativeMetadataRow | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const row = raw as Projected
  const target = typeof row.rawWorkspace === 'string' ? scope.get(row.rawWorkspace) : undefined
  if (!target || !id(row.tabId) || !id(row.sessionId, 256) || row.recordId !== row.sessionId
    || row.schema !== 2 || !id(row.provider, 128) || row.host !== 'local' || row.distro !== null
    || row.workspaceKind !== (target.projectId !== null ? 'git-worktree' : 'folder')) return null
  const title = typeof row.title === 'string' && row.title.length <= 512
    ? row.title.replace(/\s+/g, ' ').trim() || null : null
  return {
    workspaceId: target.workspaceId, rowId: row.tabId, sessionId: row.sessionId,
    provider: row.provider, title,
    account: options.includeAccounts ? accountFor(row, profile, home, options.rosters ?? []) : unknownAccount()
  }
}

type FixtureLaunch = Readonly<{ profilePath: string; homePath?: string; executable?: string; timeoutMs?: number; maxBytes?: number }>

/** Synthetic test seam. Production supplies only fixed local paths below. */
export async function readNativeSessionMetadataAt(
  targets: readonly NativeWorkspaceTarget[], launch: FixtureLaunch, options: NativeMetadataOptions = {}
): Promise<NativeMetadataResult> {
  const scope = scopes(targets)
  if (!scope || !safePath(launch.profilePath) || (launch.homePath !== undefined && !safePath(launch.homePath))) {
    return { state: 'unsupported', reason: 'unsupported-host' }
  }
  if (scope.size === 0) return { state: 'ok', rows: [], truncated: false }
  if (options.signal?.aborted) return { state: 'unavailable', reason: 'cancelled' }
  const executable = launch.executable ?? SQLITE
  const database = join(launch.profilePath, 'agent-session-domain.db')
  const timeout = launch.timeoutMs ?? DEADLINE_MS
  const maximum = launch.maxBytes ?? MAX_BYTES
  if (!safePath(executable) || !Number.isInteger(timeout) || timeout < 1 || timeout > DEADLINE_MS
    || !Number.isInteger(maximum) || maximum < 1 || maximum > MAX_BYTES) return { state: 'unsupported', reason: 'unsupported-host' }
  try {
    for (const [path, directory] of [[launch.profilePath, true], [database, false], [executable, false]] as const) {
      const stat = await lstat(path)
      if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile())
        || await realpath(path) !== path) return { state: 'unsupported', reason: 'unsupported-host' }
    }
    await access(executable, constants.X_OK)
  } catch { return { state: 'unsupported', reason: 'unsupported-host' } }
  const sql = query(scope, options.includeAccounts === true)
  if (Buffer.byteLength(sql) > 96 * 1024) return { state: 'unsupported', reason: 'unsupported-host' }
  if (options.signal?.aborted) return { state: 'unavailable', reason: 'cancelled' }
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>
    let finished = false
    let failure: 'unavailable' | 'cancelled' | 'timeout' | 'output-limit' | null = null
    let length = 0
    const chunks: Buffer[] = []
    const kill = (): void => {
      if (!child?.pid) return
      try { process.kill(-child.pid, 'SIGKILL') } catch { try { child.kill('SIGKILL') } catch { /* Gone. */ } }
    }
    const done = (result: NativeMetadataResult): void => {
      if (finished) return
      finished = true
      clearTimeout(deadline)
      options.signal?.removeEventListener('abort', abort)
      kill()
      chunks.length = 0
      child?.stdin?.destroy()
      child?.stdout?.destroy()
      resolve(result)
    }
    const stop = (reason: NonNullable<typeof failure>): void => {
      failure = reason
      done({ state: 'unavailable', reason })
    }
    const abort = (): void => stop('cancelled')
    const deadline = setTimeout(() => stop('timeout'), timeout)
    try {
      child = spawn(executable, [
        '-safe', '-readonly', '-nofollow', '-init', '/dev/null', '-batch', '-bail', '-json',
        '-cmd', '.timeout 250', '-cmd', 'PRAGMA query_only=ON; PRAGMA trusted_schema=OFF;', database
      ], { cwd: launch.profilePath, env: { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' }, shell: false, detached: true, stdio: ['pipe', 'pipe', 'ignore'] })
      options.signal?.addEventListener('abort', abort, { once: true })
      child.stdout?.on('data', (chunk: Buffer) => {
        if (finished) return
        length += chunk.byteLength
        if (length > maximum) stop('output-limit')
        else chunks.push(Buffer.from(chunk))
      })
      child.stdout?.once('error', () => stop('unavailable'))
      child.stdin?.once('error', () => stop('unavailable'))
      child.once('error', () => stop('unavailable'))
      child.once('close', (code) => {
        if (finished) return
        if (code !== 0) return stop('unavailable')
        try {
          const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
          const raw: unknown = text.trim() ? JSON.parse(text) : []
          if (!Array.isArray(raw) || raw.length > MAX_ROWS + 1) return stop('unavailable')
          const selected = raw.slice(0, MAX_ROWS)
          const rows = selected.map((value) => project(value, scope, launch.profilePath, launch.homePath, options))
            .filter((value): value is NativeMetadataRow => value !== null)
          const unique = new Set(rows.map((row) => row.rowId))
          if (unique.size !== rows.length) return stop('unavailable')
          done({ state: 'ok', rows, truncated: raw.length > MAX_ROWS || rows.length < selected.length })
        } catch { stop('unavailable') }
      })
      child.stdin?.end(sql + '\n')
      if (options.signal?.aborted) abort()
    } catch { stop('unavailable') }
  })
}

export const readNativeSessionMetadata: NativeMetadataReader = async (targets, options = {}) => {
  if (targets.length === 0) return { state: 'ok', rows: [], truncated: false }
  if (process.platform !== 'darwin' || !safePath(process.env.ORCA_USER_DATA_PATH)) {
    return { state: 'unsupported', reason: 'unsupported-host' }
  }
  return readNativeSessionMetadataAt(targets, {
    profilePath: process.env.ORCA_USER_DATA_PATH,
    ...(safePath(process.env.HOME) ? { homePath: process.env.HOME } : {})
  }, options)
}
