import { spawn } from 'node:child_process'
import { access, lstat, readFile, realpath } from 'node:fs/promises'
import { constants } from 'node:fs'
import { isAbsolute, normalize } from 'node:path'
import {
  IDENTITY_JSON_MAX_BYTES, parseSelectedIdentityJson, parseRosterResponse,
  type IdentityProvider, type SelectedIdentity
} from '../core/identity.ts'

export type IdentityCliFailure = {
  state: 'unsupported' | 'unavailable'
  reason: 'unsupported-host' | 'unavailable' | 'cancelled' | 'timeout' | 'output-limit'
}
export type IdentityCliResult = { state: 'ok'; selection: SelectedIdentity } | IdentityCliFailure
export type AccountRosterResult = ({ state: 'ok' } & ReturnType<typeof parseRosterResponse>) | IdentityCliFailure
type CommandResult<T> = { state: 'ok'; value: T } | IdentityCliFailure

export type IdentityReader = (
  provider: IdentityProvider, options?: { signal?: AbortSignal }
) => Promise<IdentityCliResult>
export type AccountRosterReader = (
  provider: IdentityProvider, options?: { signal?: AbortSignal; includeConflicts?: boolean }
) => Promise<AccountRosterResult>

const APP = '/Applications/Orca.app'
const RESOURCES = `${APP}/Contents/Resources`
const EXECUTABLE = `${RESOURCES}/bin/orca`
const TIMEOUT_MS = 3_000

const safePath = (value: unknown): value is string => typeof value === 'string'
  && value.length > 0 && value.length <= 4096 && isAbsolute(value)
  && normalize(value) === value && !/[\u0000-\u001f\u007f]/.test(value)

// This is a new environment, never an inherited environment with a few keys removed.
// The worker's profile pointer is provided by Orca itself. No profile fallback is allowed.
export function buildCliEnvironment(
  source: Readonly<Record<string, string | undefined>>
): Readonly<Record<string, string>> | null {
  if (!safePath(source.ORCA_USER_DATA_PATH)) return null
  const env: Record<string, string> = {
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    LANG: 'C', LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0',
    ORCA_USER_DATA_PATH: source.ORCA_USER_DATA_PATH,
    ORCA_BACKGROUND_LAUNCH: '1',
    // The stock launcher can otherwise execute an AOT binary from a writable profile.
    ORCA_DISABLE_BUN_AOT_RUNTIME: '1'
  }
  if (safePath(source.HOME)) env.HOME = source.HOME
  return Object.freeze(env)
}

async function regular(path: string, directory: boolean): Promise<boolean> {
  const stat = await lstat(path)
  return !stat.isSymbolicLink() && (directory ? stat.isDirectory() : stat.isFile())
}

export async function inspectPackagedCliSupport(): Promise<boolean> {
  if (process.platform !== 'darwin') return false
  const directories = [APP, `${APP}/Contents`, RESOURCES, `${RESOURCES}/bin`]
  const files = [
    EXECUTABLE,
    `${APP}/Contents/MacOS/Orca`,
    `${RESOURCES}/app.asar.unpacked/out/cli/index.js`,
    `${RESOURCES}/app.asar.unpacked/out/package.json`
  ]
  for (const path of directories) {
    if (!(await regular(path, true)) || await realpath(path) !== path) return false
  }
  for (const path of files) {
    if (!(await regular(path, false)) || await realpath(path) !== path) return false
  }
  const helper = `${APP}/Contents/Helpers/Orca Agents.app/Contents/MacOS/Orca Agents`
  try {
    if (!(await regular(helper, false)) || await realpath(helper) !== helper) return false
    await access(helper, constants.X_OK)
  } catch (error) {
    // Without its optional Node helper the stock launcher uses the checked Electron.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false
  }
  await access(EXECUTABLE, constants.X_OK)
  const packagePath = `${RESOURCES}/app.asar.unpacked/out/package.json`
  if ((await lstat(packagePath)).size > 65_536) return false
  const version = JSON.parse(await readFile(packagePath, 'utf8')).version
  const release = typeof version === 'string' ? /^1\.4\.(\d+)$/.exec(version) : null
  // Newer 1.4 releases still have to satisfy the strict response parser.
  return !!release && Number.isSafeInteger(Number(release[1])) && Number(release[1]) >= 312
}

type CliLaunch = {
  executable: string
  cwd: string
  env: Readonly<Record<string, string | undefined>>
  timeoutMs?: number
  maxBytes?: number
}

// Low-level seam for synthetic subprocess tests. Production supplies only fixed app
// paths below; neither the panel nor any setting can supply this launch description.
async function runAccountCommand<T>(
  provider: IdentityProvider, launch: CliLaunch,
  parse: (provider: IdentityProvider, text: string) => T, signal?: AbortSignal
): Promise<CommandResult<T>> {
  const env = buildCliEnvironment(launch.env)
  const timeoutMs = launch.timeoutMs ?? TIMEOUT_MS
  const maxBytes = launch.maxBytes ?? IDENTITY_JSON_MAX_BYTES
  if ((provider !== 'claude' && provider !== 'codex') || !env
    || !safePath(launch.executable) || !safePath(launch.cwd)
    || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > TIMEOUT_MS
    || !Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > IDENTITY_JSON_MAX_BYTES) {
    return { state: 'unsupported', reason: 'unsupported-host' }
  }
  if (signal?.aborted) return { state: 'unavailable', reason: 'cancelled' }
  try {
    if (!(await regular(launch.executable, false)) || !(await regular(launch.cwd, true))
      || !(await regular(env.ORCA_USER_DATA_PATH!, true))) {
      return { state: 'unsupported', reason: 'unsupported-host' }
    }
    await access(launch.executable, constants.X_OK)
  } catch {
    return { state: 'unsupported', reason: 'unsupported-host' }
  }
  if (signal?.aborted) return { state: 'unavailable', reason: 'cancelled' }

  return new Promise((resolve) => {
    let finished = false
    let failure: 'unavailable' | 'cancelled' | 'timeout' | 'output-limit' | null = null
    let bytes = 0
    const chunks: Buffer[] = []
    let killTimer: ReturnType<typeof setTimeout> | undefined
    let cleanupTimer: ReturnType<typeof setTimeout> | undefined
    let child: ReturnType<typeof spawn>

    const killGroup = (signal: NodeJS.Signals): void => {
      if (!child?.pid) return
      try { process.kill(-child.pid, signal) } catch {
        try { child.kill(signal) } catch { /* The child may already be gone. */ }
      }
    }
    const done = (result: CommandResult<T>): void => {
      if (finished) return
      finished = true
      clearTimeout(deadline)
      clearTimeout(killTimer)
      clearTimeout(cleanupTimer)
      // The query owns a detached group; no descendant may outlive any outcome.
      killGroup('SIGKILL')
      signal?.removeEventListener('abort', abort)
      chunks.length = 0
      child?.stdout?.destroy()
      resolve(result)
    }
    const stop = (reason: NonNullable<typeof failure>): void => {
      if (finished || failure) return
      failure = reason
      chunks.length = 0
      killGroup('SIGTERM')
      killTimer = setTimeout(() => killGroup('SIGKILL'), 100)
      cleanupTimer = setTimeout(() => {
        killGroup('SIGKILL')
        done({ state: 'unavailable', reason })
      }, 500)
    }
    const abort = (): void => stop('cancelled')
    const deadline = setTimeout(() => stop('timeout'), timeoutMs)

    try {
      child = spawn(launch.executable, ['account', 'list', '--agent', provider, '--json'], {
        cwd: launch.cwd, env, shell: false, detached: true,
        stdio: ['ignore', 'pipe', 'ignore']
      })
      signal?.addEventListener('abort', abort, { once: true })
      child.stdout?.on('data', (chunk: Buffer) => {
        if (failure || finished) return
        bytes += chunk.byteLength
        if (bytes > maxBytes) stop('output-limit')
        else chunks.push(Buffer.from(chunk))
      })
      child.stdout?.once('error', () => stop('unavailable'))
      child.once('error', () => done({ state: 'unavailable', reason: 'unavailable' }))
      child.once('close', (code) => {
        if (finished) return
        if (failure) {
          done({ state: 'unavailable', reason: failure })
        } else if (code !== 0) {
          done({ state: 'unavailable', reason: 'unavailable' })
        } else {
          try {
            const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
            done({ state: 'ok', value: parse(provider, text) })
          } catch {
            done({ state: 'unavailable', reason: 'unavailable' })
          }
        }
      })
      if (signal?.aborted) abort()
    } catch {
      killGroup('SIGKILL')
      done({ state: 'unavailable', reason: 'unavailable' })
    }
  })
}

export async function runAccountList(
  provider: IdentityProvider, launch: CliLaunch, signal?: AbortSignal
): Promise<IdentityCliResult> {
  const result = await runAccountCommand(provider, launch, parseSelectedIdentityJson, signal)
  return result.state === 'ok' ? { state: 'ok', selection: result.value } : result
}

export async function runAccountRoster(
  provider: IdentityProvider, launch: CliLaunch, signal?: AbortSignal, includeConflicts = false
): Promise<AccountRosterResult> {
  const result = await runAccountCommand(provider, launch,
    (agent, text) => parseRosterResponse(agent, text, includeConflicts), signal)
  return result.state === 'ok' ? { state: 'ok', ...result.value } : result
}

export const readLocalSelectedIdentity: IdentityReader = async (provider, options) => {
  try {
    if (!(await inspectPackagedCliSupport())) return { state: 'unsupported', reason: 'unsupported-host' }
    // Read only the two host-supplied routing values the child needs. Never copy process.env.
    return await runAccountList(provider, {
      executable: EXECUTABLE, cwd: RESOURCES,
      env: { ORCA_USER_DATA_PATH: process.env.ORCA_USER_DATA_PATH, HOME: process.env.HOME }
    }, options?.signal)
  } catch {
    return { state: 'unsupported', reason: 'unsupported-host' }
  }
}

// Only the explicit project enrichment action uses the private roster. No roster
// map, profile path or raw CLI JSON is returned by a panel request or status event.
export const readLocalAccountRoster: AccountRosterReader = async (provider, options) => {
  try {
    if (!(await inspectPackagedCliSupport())) return { state: 'unsupported', reason: 'unsupported-host' }
    return await runAccountRoster(provider, {
      executable: EXECUTABLE, cwd: RESOURCES,
      env: { ORCA_USER_DATA_PATH: process.env.ORCA_USER_DATA_PATH, HOME: process.env.HOME }
    }, options?.signal, options?.includeConflicts)
  } catch {
    return { state: 'unsupported', reason: 'unsupported-host' }
  }
}
