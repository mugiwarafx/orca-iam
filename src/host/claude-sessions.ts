import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { normalizeIdentityEmail, type AccountRoster } from "../core/identity.ts";
import type { SessionProfileEvidence, SessionProfileMatch } from "../core/agents.ts";

export const CLAUDE_SESSION_DIRECTORY_LIMIT = 32;
export const CLAUDE_SESSION_FILE_LIMIT = 512;
export const CLAUDE_SESSION_FILE_MAX_BYTES = 16_384;

export type ClaudeSessionTarget = Readonly<{ workspaceId: string; workspacePath: string; terminalId: string; sessionId: string }>;
export type ClaudeSessionProfileInput = Readonly<{ targets: readonly ClaudeSessionTarget[]; roster: AccountRoster; signal?: AbortSignal }>;
export type ClaudeSessionProfileResult =
  | Readonly<{ state: "ok"; matches: readonly SessionProfileMatch[]; partial: boolean }>
  | Readonly<{ state: "unsupported" | "unavailable"; reason: "unsupported-runtime" | "invalid-input" | "aborted" }>;

const NUMERIC_FIELDS = ["startedAt", "peerProtocol", "nameSince", "updatedAt", "statusUpdatedAt", "promptedAt"];
const TEXT_FIELDS = ["procStart", "version", "kind", "entrypoint", "pidDomain", "messagingSocketPath", "name", "nameSource", "status", "waitingFor"];
const METADATA = new Set(["pid", "sessionId", "cwd", "asksForConvertedSkills", "peerFeatures", ...NUMERIC_FIELDS, ...TEXT_FIELDS]);
function invalid(): never { throw new Error("Unavailable session profile"); }
function identifier(value: unknown, maximum = 1024): string {
  if (typeof value !== "string" || !value.length || value.length > maximum || /[\u0000-\u001f\u007f-\u009f]/.test(value)) invalid();
  return value;
}
function canonicalPath(value: unknown): string {
  const path = identifier(value, 4096);
  if (!isAbsolute(path) || resolve(path) !== path) invalid();
  return path;
}
async function directory(path: string): Promise<boolean> {
  const stat = await lstat(path);
  return stat.isDirectory() && !stat.isSymbolicLink() && await realpath(path) === path;
}
function duplicateMembers(text: string, decoded: unknown): boolean {
  let quoted = false, escaped = false, raw = 0, members = 0;
  for (const character of text) {
    if (quoted) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') quoted = false;
    } else if (character === '"') quoted = true;
    else if (character === ":") raw += 1;
  }
  const pending = [decoded];
  while (pending.length) {
    const value = pending.pop();
    if (!value || typeof value !== "object") continue;
    const values = Object.values(value);
    if (!Array.isArray(value)) members += values.length;
    pending.push(...values);
  }
  return raw !== members;
}
function metadata(text: string, filenamePid: number): { pid: number; sessionId: string; cwd: string } {
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== "object" || Array.isArray(value) || duplicateMembers(text, value)) invalid();
  const raw = value as Record<string, unknown>;
  if (Object.keys(raw).some((key) => !METADATA.has(key))) invalid();
  if (raw.pid !== filenamePid || !Number.isSafeInteger(raw.pid) || filenamePid < 1 || filenamePid > 2_147_483_647) invalid();
  for (const key of NUMERIC_FIELDS) {
    if (Object.hasOwn(raw, key) && (typeof raw[key] !== "number" || !Number.isFinite(raw[key]) || (raw[key] as number) < 0)) invalid();
  }
  for (const key of TEXT_FIELDS) {
    if (Object.hasOwn(raw, key) && (typeof raw[key] !== "string" || (raw[key] as string).length > 4096 || (raw[key] as string).includes("\0"))) invalid();
  }
  if (Object.hasOwn(raw, "asksForConvertedSkills") && raw.asksForConvertedSkills !== null && typeof raw.asksForConvertedSkills !== "boolean") invalid();
  if (Object.hasOwn(raw, "peerFeatures") && (!raw.peerFeatures || typeof raw.peerFeatures !== "object" || Object.keys(raw.peerFeatures).length > 100)) invalid();
  return { pid: filenamePid, sessionId: identifier(raw.sessionId, 512), cwd: canonicalPath(raw.cwd) };
}
async function readMetadata(path: string, pid: number): Promise<{ pid: number; sessionId: string; cwd: string }> {
  const before = await lstat(path);
  if (!before.isFile() || before.isSymbolicLink() || before.size > CLAUDE_SESSION_FILE_MAX_BYTES || await realpath(path) !== path) invalid();
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino || stat.size > CLAUDE_SESSION_FILE_MAX_BYTES) invalid();
    const buffer = Buffer.alloc(CLAUDE_SESSION_FILE_MAX_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const after = await handle.stat();
    const current = await lstat(path);
    if (bytesRead > CLAUDE_SESSION_FILE_MAX_BYTES || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs
      || current.isSymbolicLink() || current.dev !== stat.dev || current.ino !== stat.ino || await realpath(path) !== path) invalid();
    return metadata(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, bytesRead)), pid);
  } finally { await handle.close(); }
}
function livePid(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** Dependency injection keeps synthetic tests away from real profiles and user processes. */
export function createClaudeSessionProfileReader(options: Readonly<{ homeDirectory: string; profileDirectory: string; processAlive?: (pid: number) => boolean }>) {
  return async function read(input: ClaudeSessionProfileInput): Promise<ClaudeSessionProfileResult> {
    if (process.platform === "win32") return { state: "unsupported", reason: "unsupported-runtime" };
    if (input.signal?.aborted) return { state: "unavailable", reason: "aborted" };
    try {
      if (input.roster.provider !== "claude" || input.roster.state !== "ready" || !Array.isArray(input.targets) || input.targets.length > 500) invalid();
      const allTargets = input.targets.map((value) => ({ workspaceId: identifier(value.workspaceId), workspacePath: canonicalPath(value.workspacePath), terminalId: identifier(value.terminalId), sessionId: identifier(value.sessionId, 512) }));
      const targetCounts = new Map<string, number>();
      for (const target of allTargets) targetCounts.set(target.sessionId, (targetCounts.get(target.sessionId) ?? 0) + 1);
      const targets = allTargets.filter((target) => targetCounts.get(target.sessionId) === 1);
      if (!targets.length) return { state: "ok", matches: Object.freeze([]), partial: allTargets.length > 0 };
      for (const target of targets) if (!await directory(target.workspacePath)) invalid();
      const profileDirectory = canonicalPath(options.profileDirectory);
      if (!await directory(profileDirectory)) invalid();
      const roots: { home: string; profile: SessionProfileEvidence }[] = [];
      for (const value of input.roster.managedHomes) {
        const accountId = identifier(value.accountId, 256);
        const home = canonicalPath(value.home);
        if (!/^[A-Za-z0-9_-]+$/.test(accountId) || home !== join(profileDirectory, "claude-profiles", accountId, "home")) invalid();
        const hasEmail = Object.hasOwn(input.roster.byAccountId, accountId);
        if (value.loginMismatch === true) {
          // Keep conflicts in the uniqueness check without attributing either login.
          if (hasEmail) invalid();
          roots.push({ home, profile: { source: "profile-conflict", email: null, accountId } });
        } else {
          const email = hasEmail ? normalizeIdentityEmail(input.roster.byAccountId[accountId]) : null;
          if (!email) invalid();
          roots.push({ home, profile: { source: "session-profile", email, accountId } });
        }
      }
      const systemHome = join(canonicalPath(options.homeDirectory), ".claude");
      if (input.roster.systemHome === systemHome) {
        const email = normalizeIdentityEmail(input.roster.systemEmail);
        if (email) roots.push({ home: systemHome, profile: { source: "session-profile", email, accountId: null } });
      }
      if (roots.length > CLAUDE_SESSION_DIRECTORY_LIMIT || new Set(roots.map((root) => root.home)).size !== roots.length) invalid();
      const observations: { sessionId: string; cwd: string; profile: SessionProfileEvidence }[] = [];
      let files = 0;
      let unsafe = false;
      for (const root of roots) {
        if (input.signal?.aborted) return { state: "unavailable", reason: "aborted" };
        try {
          if (!await directory(root.home)) invalid();
          const sessions = join(root.home, "sessions");
          try { if (!await directory(sessions)) invalid(); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
          const entries = await opendir(sessions);
          let entriesSeen = 0;
          for await (const entry of entries) {
            if (input.signal?.aborted) return { state: "unavailable", reason: "aborted" };
            entriesSeen += 1;
            if (entriesSeen > CLAUDE_SESSION_FILE_LIMIT * 2) invalid();
            const match = /^([1-9]\d{0,9})\.json$/.exec(entry.name);
            if (!match) continue;
            files += 1;
            if (files > CLAUDE_SESSION_FILE_LIMIT) invalid();
            if (!entry.isFile() || entry.isSymbolicLink()) invalid();
            const item = await readMetadata(join(sessions, entry.name), Number(match[1]));
            const relevant = targets.some((target) => {
              const tail = relative(target.workspacePath, item.cwd);
              return target.sessionId === item.sessionId && tail !== ".." && !tail.startsWith(`..${sep}`) && !isAbsolute(tail);
            });
            if (!relevant) continue;
            if (!(options.processAlive ?? livePid)(item.pid)) continue;
            if (!await directory(item.cwd)) invalid();
            observations.push({ sessionId: item.sessionId, cwd: item.cwd, profile: root.profile });
          }
        } catch { unsafe = true; }
      }
      if (unsafe) return { state: "ok", matches: Object.freeze([]), partial: true };
      const matches: SessionProfileMatch[] = [];
      for (const target of targets) {
        const candidates = observations.filter((item) => {
          const tail = relative(target.workspacePath, item.cwd);
          return item.sessionId === target.sessionId && tail !== ".." && !tail.startsWith(`..${sep}`) && !isAbsolute(tail);
        });
        if (candidates.length !== 1) continue;
        const item = candidates[0]!;
        matches.push(Object.freeze({ workspaceId: target.workspaceId, terminalId: target.terminalId, sessionId: target.sessionId, provider: "claude", ...item.profile }));
      }
      return { state: "ok", matches: Object.freeze(matches), partial: targets.length !== allTargets.length };
    } catch { return { state: "unavailable", reason: "invalid-input" }; }
  };
}

export async function readClaudeSessionProfiles(input: ClaudeSessionProfileInput): Promise<ClaudeSessionProfileResult> {
  const profileDirectory = process.env.ORCA_USER_DATA_PATH;
  if (!profileDirectory) return { state: "unavailable", reason: "invalid-input" };
  return createClaudeSessionProfileReader({ homeDirectory: homedir(), profileDirectory })(input);
}
