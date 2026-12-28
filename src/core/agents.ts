import { knownProvider, providerOf } from "./providers.ts";
import { normalizeIdentityEmail, type AccountRoster, type ConflictEmails } from "./identity.ts";
import type { Policy } from "./policy.ts";

export type NativeMetadataRow = Readonly<{
  workspaceId: string;
  rowId: string;
  sessionId: string;
  provider: string;
  title: string | null;
  account: Readonly<{
    kind: "managed" | "system" | "unknown";
    accountId: string | null;
    evidence: "acquired-receipt" | "launch-record" | "none";
    owner: "live" | "saved" | "unknown";
  }>;
}>;

export type SessionProfileEvidence =
  | Readonly<{ source: "session-profile"; email: string; accountId: string | null }>
  | Readonly<{ source: "profile-conflict"; email: null; accountId: string }>;

export type SessionProfileMatch = SessionProfileEvidence & Readonly<{
  workspaceId: string;
  terminalId: string;
  sessionId: string;
  provider: "claude";
}>;

export type OpenAgentRow = Readonly<{
  key: string;
  surface: "terminal" | "native";
  title: string;
  provider: string;
  providerLabel: string;
  state: "working" | "blocked" | "waiting" | "done" | "unknown";
  workspaceLabel: string;
  currentWorkspace: boolean;
  active: boolean | null;
  account: Readonly<{
    state: "detected" | "unavailable" | "unsupported" | "profile-conflict" | "sign-in-required";
    email: string | null;
    evidence: "last-launch" | "system-profile-now" | "session-profile" | null;
  }>;
  details: Readonly<{ terminalId: string | null; sessionId: string | null; tabId: string | null; accountId: string | null }>;
}>;

export type OpenAgentSnapshot = Readonly<{
  state: "ready" | "unknown";
  projectId: string | null;
  currentWorkspaceLabel: string;
  rows: readonly OpenAgentRow[];
  partial: boolean;
  unlinkedStatuses?: number;
  reason: "ready" | "invalid-input" | "scope-unknown";
}>;

/** Stable session coordinates only. A row number or an account ID cannot select a login. */
export type ConflictTarget = Readonly<{ sessionId: string; tabId: string | null; terminalId: string | null }>;

export function parseConflictTarget(value: unknown): ConflictTarget | null {
  try {
    const raw = fields(value, ["sessionId", "tabId", "terminalId"]);
    if ((raw.tabId === null) === (raw.terminalId === null)) return null;
    return { sessionId: id(raw.sessionId, 512), tabId: raw.tabId === null ? null : id(raw.tabId, 512),
      terminalId: raw.terminalId === null ? null : id(raw.terminalId) };
  } catch { return null; }
}

export type OpenAgentInput = Readonly<{
  context: unknown;
  workspaces: unknown;
  batches: readonly Readonly<{ workspaceId: string; agents: unknown; terminals: unknown }>[];
  nativeRows?: readonly NativeMetadataRow[];
  nativeTruncated?: boolean;
  rosters?: readonly AccountRoster[];
  sessionProfiles?: readonly SessionProfileMatch[];
  activeTerminalId?: string | null;
  activeNativeTabId?: string | null;
}>;

export const OPEN_AGENT_WORKSPACE_LIMIT = 32;
export const OPEN_AGENT_ROW_LIMIT = 500;

const UNSAFE_TEXT = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function invalid(): never { throw new Error("Invalid agent snapshot"); }
function fields(value: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) invalid();
  const result: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || (!required.includes(key) && !optional.includes(key))) invalid();
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) invalid();
    result[key] = descriptor.value;
  }
  if (required.some((key) => !Object.hasOwn(result, key))) invalid();
  return result;
}
function id(value: unknown, maximum = 1024): string {
  if (typeof value !== "string" || !value.length || value.length > maximum || /[\u0000-\u001f\u007f-\u009f]/.test(value)) invalid();
  return value;
}
function list(value: unknown, maximum: number): unknown[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length > maximum || Reflect.ownKeys(value).length !== value.length + 1) invalid();
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) invalid();
  }
  return value;
}
function label(value: unknown, excluded: readonly (string | null)[] = []): string | null {
  if (typeof value !== "string" || value.length > 512 || UNSAFE_TEXT.test(value)) return null;
  const text = value.replace(/\s+/g, " ").trim();
  return text && !UUID.test(text) && !excluded.includes(text) ? text : null;
}
function noAccount(provider: string): OpenAgentRow["account"] {
  return Object.freeze({ state: provider === "claude" || provider === "claude-agent-teams" || provider === "codex" ? "unavailable" : "unsupported", email: null, evidence: null });
}
function detected(email: unknown, evidence: "last-launch" | "system-profile-now" | "session-profile", fallback: OpenAgentRow["account"]): OpenAgentRow["account"] {
  const normalized = normalizeIdentityEmail(email);
  return normalized ? Object.freeze({ state: "detected", email: normalized, evidence }) : fallback;
}
const PROFILE_CONFLICT = Object.freeze({ state: "profile-conflict", email: null, evidence: null } as const);
const SIGN_IN_REQUIRED = Object.freeze({ state: "sign-in-required", email: null, evidence: null } as const);

// A saved profile can be identified even when its login cannot. Keep both
// addresses and the account ID out of the observation and policy comparison.
function hasLoginConflict(roster: AccountRoster, accountId: string): boolean {
  if (roster.provider !== "claude" || Object.hasOwn(roster.byAccountId, accountId)) return false;
  const homes = roster.managedHomes.map((value) => fields(value, ["accountId", "home"], ["loginMismatch"]))
    .filter((home) => home.accountId === accountId);
  return homes.length === 1 && homes[0]!.loginMismatch === true;
}
function safeRoster(rosters: readonly AccountRoster[] | undefined, provider: string): AccountRoster | null {
  if (!rosters) return null;
  const matches = list(rosters, 2).filter((value) => value && typeof value === "object" && (value as AccountRoster).provider === provider);
  if (matches.length !== 1) return null;
  const roster = fields(matches[0], ["provider", "state", "byAccountId", "managedHomes", "systemEmail", "systemHome", "reason"], ["signInRequiredIds"]);
  if (roster.state !== "ready" || roster.reason !== "roster-ready") return null;
  const emails = roster.byAccountId;
  if (!emails || typeof emails !== "object" || Array.isArray(emails)) invalid();
  const names = Object.keys(emails);
  if (roster.signInRequiredIds !== undefined) {
    if (provider !== "claude") invalid();
    for (const saved of list(roster.signInRequiredIds, 100)) {
      if (Object.hasOwn(emails, id(saved, 256))) invalid();
    }
  }
  if (names.length > 100) invalid();
  const checked = fields(emails, [], names);
  for (const name of names) {
    if (id(name, 256) !== name || !normalizeIdentityEmail(checked[name])) invalid();
  }
  if (roster.systemEmail !== null && !normalizeIdentityEmail(roster.systemEmail)) invalid();
  list(roster.managedHomes, 100);
  if (roster.systemHome !== null) id(roster.systemHome, 4096);
  return matches[0] as AccountRoster;
}

/** Project only current local project surfaces. Account observations never enter launch policy. */
export function projectOpenAgents(input: OpenAgentInput): OpenAgentSnapshot {
  const unavailable = (reason: "invalid-input" | "scope-unknown"): OpenAgentSnapshot => Object.freeze({
    state: "unknown", projectId: null, currentWorkspaceLabel: "Current workspace", rows: Object.freeze([]), partial: false, reason,
  });
  try {
    const raw = fields(input, ["context", "workspaces", "batches"], ["nativeRows", "nativeTruncated", "rosters", "sessionProfiles", "activeTerminalId", "activeNativeTabId"]);
    if (raw.context === null) return unavailable("scope-unknown");
    const context = fields(raw.context, ["branch", "displayName", "terminals"], ["workspaceId"]);
    if (!context.workspaceId) return unavailable("scope-unknown");
    const focusedId = id(context.workspaceId);
    list(context.terminals, 50);
    const catalog = fields(raw.workspaces, ["workspaces", "truncated"], ["statusTruncated"]);
    if (typeof catalog.truncated !== "boolean") invalid();
    const workspaces = list(catalog.workspaces, 500).map((value) => {
      const row = fields(value, ["id", "kind", "name", "path", "branch", "hostId"], ["project", "projectId", "status"]);
      const workspaceId = id(row.id);
      if (row.kind !== "worktree" && row.kind !== "folder") invalid();
      if (typeof row.name !== "string" || typeof row.path !== "string") invalid();
      if (row.hostId !== null) id(row.hostId);
      const projectId = row.projectId === undefined || row.projectId === null ? null : id(row.projectId);
      return { workspaceId, projectId, local: row.hostId === "local", name: label(row.name, [workspaceId, projectId]) };
    });
    const focused = workspaces.filter((row) => row.workspaceId === focusedId);
    if (focused.length !== 1 || !focused[0]!.local || !focused[0]!.projectId) return unavailable("scope-unknown");
    const projectId = focused[0]!.projectId;
    const currentWorkspaceLabel = label(context.displayName, [focusedId, projectId]) ?? focused[0]!.name ?? "Current workspace";
    let partial = catalog.truncated || raw.nativeTruncated === true;
    let unlinkedStatuses = 0;
    const scoped = workspaces.filter((row) => row.local && row.projectId === projectId)
      .sort((left, right) => Number(right.workspaceId === focusedId) - Number(left.workspaceId === focusedId));
    if (new Set(scoped.map((row) => row.workspaceId)).size !== scoped.length) return unavailable("scope-unknown");
    if (scoped.length > OPEN_AGENT_WORKSPACE_LIMIT) partial = true;
    const allowed = new Map(scoped.slice(0, OPEN_AGENT_WORKSPACE_LIMIT).map((row) => [row.workspaceId, row]));
    const batches = list(raw.batches, 500).map((value) => fields(value, ["workspaceId", "agents", "terminals"]));
    const rows: OpenAgentRow[] = [];
    const usedTerminals = new Set<string>();
    const duplicateTerminals = new Set<string>();
    const activeTerminal = raw.activeTerminalId == null ? null : id(raw.activeTerminalId);
    const activeNative = raw.activeNativeTabId == null ? null : id(raw.activeNativeTabId);
    const profiles = raw.sessionProfiles === undefined ? [] : list(raw.sessionProfiles, 500);
    const rosters = raw.rosters as readonly AccountRoster[] | undefined;
    for (const [workspaceId, workspace] of allowed) {
      const matching = batches.filter((batch) => batch.workspaceId === workspaceId);
      if (matching.length !== 1) { partial = true; continue; }
      try {
        const batch = matching[0]!;
        const terminalsResult = fields(batch.terminals, ["terminals", "truncated"]);
        if (typeof terminalsResult.truncated !== "boolean") invalid();
        if (terminalsResult.truncated) partial = true;
        const terminals = new Map<string, string | null>();
        for (const value of list(terminalsResult.terminals, 50)) {
          const terminal = fields(value, ["id"], ["title"]);
          const terminalId = id(terminal.id);
          if (terminals.has(terminalId)) invalid();
          terminals.set(terminalId, label(terminal.title, [terminalId]));
        }
        const seen = new Map<string, { signature: string; row: OpenAgentRow }>();
        const agents = fields(batch.agents, ["agents"]);
        for (const value of list(agents.agents, 50)) {
          const agent = fields(value, ["terminalId", "title", "agent", "state", "stateStartedAt"], ["sessionId", "task"]);
          if (agent.terminalId === null) { unlinkedStatuses += 1; continue; }
          const terminalId = id(agent.terminalId);
          if (!terminals.has(terminalId)) { partial = true; continue; }
          if (!["working", "blocked", "waiting", "done"].includes(agent.state as string) || typeof agent.stateStartedAt !== "number" || !Number.isFinite(agent.stateStartedAt)) invalid();
          const sessionId = agent.sessionId == null ? null : id(agent.sessionId, 512);
          const [provider, providerLabel] = providerOf(agent.agent);
          const identityProvider = provider === "claude-agent-teams" ? "claude" : provider;
          let account = noAccount(provider);
          let accountId: string | null = null;
          const roster = safeRoster(rosters, identityProvider);
          if (identityProvider === "claude" && sessionId && roster) {
            const claims = profiles.map((claim) => fields(claim, ["workspaceId", "terminalId", "sessionId", "provider", "email", "accountId", "source"]))
              .filter((claim) => claim.workspaceId === workspaceId && claim.terminalId === terminalId && claim.sessionId === sessionId && claim.provider === "claude");
            if (claims.length === 1) {
              const claim = claims[0]!;
              const email = normalizeIdentityEmail(claim.email);
              const expected = claim.accountId === null ? roster.systemEmail
                : typeof claim.accountId === "string" && Object.hasOwn(roster.byAccountId, claim.accountId) ? roster.byAccountId[claim.accountId] : null;
              if (claim.source === "profile-conflict" && claim.email === null && typeof claim.accountId === "string"
                && hasLoginConflict(roster, claim.accountId)) {
                account = PROFILE_CONFLICT;
              } else if (claim.source === "session-profile" && email && email === expected) {
                account = detected(email, "session-profile", account);
                accountId = claim.accountId as string | null;
              }
            }
          }
          const row: OpenAgentRow = Object.freeze({ key: "", surface: "terminal",
            title: label(agent.title, [terminalId, sessionId, workspaceId]) ?? label(terminals.get(terminalId), [terminalId, sessionId, workspaceId]) ?? workspace.name ?? providerLabel,
            provider, providerLabel, state: agent.state as OpenAgentRow["state"], workspaceLabel: workspace.name ?? "Workspace",
            currentWorkspace: workspaceId === focusedId, active: activeTerminal === null ? null : activeTerminal === terminalId,
            account, details: Object.freeze({ terminalId, sessionId, tabId: null, accountId }) });
          const signature = JSON.stringify([provider, sessionId]);
          if (seen.has(terminalId)) {
            if (seen.get(terminalId)!.signature !== signature) { duplicateTerminals.add(terminalId); partial = true; }
            continue;
          }
          seen.set(terminalId, { signature, row });
        }
        for (const [terminalId, { row }] of seen) {
          if (usedTerminals.has(terminalId)) { duplicateTerminals.add(terminalId); partial = true; }
          usedTerminals.add(terminalId);
          rows.push(row);
        }
      } catch { partial = true; }
    }
    const nativeKeys = new Set<string>();
    const nativeDuplicates = new Set<string>();
    for (const value of raw.nativeRows === undefined ? [] : list(raw.nativeRows, 200)) {
      try {
        const native = fields(value, ["workspaceId", "rowId", "sessionId", "provider", "title", "account"]);
        const workspace = allowed.get(id(native.workspaceId));
        if (!workspace) continue;
        const tabId = id(native.rowId, 512);
        const sessionId = id(native.sessionId, 512);
        if (nativeKeys.has(tabId)) { nativeDuplicates.add(tabId); partial = true; continue; }
        nativeKeys.add(tabId);
        const [provider, providerLabel] = providerOf(native.provider);
        const receipt = fields(native.account, ["kind", "accountId", "evidence", "owner"]);
        if (!["managed", "system", "unknown"].includes(receipt.kind as string) || !["acquired-receipt", "launch-record", "none"].includes(receipt.evidence as string) || !["live", "saved", "unknown"].includes(receipt.owner as string)) invalid();
        if (receipt.accountId !== null) id(receipt.accountId, 256);
        let account = noAccount(provider);
        let accountId: string | null = null;
        const roster = safeRoster(rosters, provider);
        if (roster && receipt.evidence !== "none" && receipt.owner !== "unknown") {
          if (receipt.kind === "managed" && typeof receipt.accountId === "string") {
            if (hasLoginConflict(roster, receipt.accountId)) {
              account = PROFILE_CONFLICT;
            } else if (roster.signInRequiredIds?.includes(receipt.accountId)) {
              account = SIGN_IN_REQUIRED;
            } else if (Object.hasOwn(roster.byAccountId, receipt.accountId)) {
              account = detected(roster.byAccountId[receipt.accountId], "last-launch", account);
              if (account.state === "detected") accountId = receipt.accountId;
            }
          } else if (provider === "codex" && receipt.kind === "system" && receipt.accountId === null) {
            account = detected(roster.systemEmail, "system-profile-now", account);
          }
        }
        rows.push(Object.freeze({ key: "", surface: "native", title: label(native.title, [tabId, sessionId, workspace.workspaceId]) ?? workspace.name ?? providerLabel,
          provider, providerLabel, state: "unknown", workspaceLabel: workspace.name ?? "Workspace", currentWorkspace: workspace.workspaceId === focusedId,
          active: activeNative === null ? null : activeNative === tabId, account,
          details: Object.freeze({ terminalId: null, sessionId, tabId, accountId }) }));
      } catch { partial = true; }
    }
    const unique = rows.filter((row) => !duplicateTerminals.has(row.details.terminalId ?? "") && !nativeDuplicates.has(row.details.tabId ?? ""));
    if (unique.length > OPEN_AGENT_ROW_LIMIT) partial = true;
    const output = unique.slice(0, OPEN_AGENT_ROW_LIMIT).map((row, index) => Object.freeze({ ...row, key: `agent-${index + 1}` }));
    return Object.freeze({ state: "ready", projectId, currentWorkspaceLabel, rows: Object.freeze(output), partial,
      ...(unlinkedStatuses ? { unlinkedStatuses } : {}), reason: "ready" });
  } catch { return unavailable("invalid-input"); }
}

/** Resolve just the clicked warning from the same scan that produced the visible rows. */
export function revealConflict(
  target: ConflictTarget, snapshot: OpenAgentSnapshot, nativeRows: readonly NativeMetadataRow[],
  sessionProfiles: readonly SessionProfileMatch[], conflicts: ReadonlyMap<string, ConflictEmails>
): (ConflictEmails & { key: string }) | null {
  if (snapshot.state !== "ready") return null;
  const matches = snapshot.rows.filter(({ details }) => details.sessionId === target.sessionId
    && details.tabId === target.tabId && details.terminalId === target.terminalId);
  const row = matches[0];
  if (matches.length !== 1 || !row || row.account.state !== "profile-conflict"
    || (row.provider !== "claude" && !(row.surface === "terminal" && row.provider === "claude-agent-teams"))) return null;
  const ids = row.surface === "native"
    ? nativeRows.filter((entry) => entry.provider === "claude" && entry.rowId === target.tabId
      && entry.sessionId === target.sessionId && entry.account.kind === "managed"
      && entry.account.evidence !== "none" && entry.account.owner !== "unknown").map((entry) => entry.account.accountId)
    : sessionProfiles.filter((entry) => entry.provider === "claude" && entry.terminalId === target.terminalId
      && entry.sessionId === target.sessionId && entry.source === "profile-conflict" && entry.email === null).map((entry) => entry.accountId);
  if (ids.length !== 1 || !ids[0]) return null;
  const pair = conflicts.get(ids[0]);
  const savedEmail = normalizeIdentityEmail(pair?.savedEmail);
  const loginEmail = normalizeIdentityEmail(pair?.loginEmail);
  return savedEmail && loginEmail ? { key: row.key, savedEmail, loginEmail } : null;
}

export type AgentObservationComparison = Readonly<{
  outcome: "violation" | "unknown" | "observed-match" | "unrestricted";
  reason: "input-invalid" | "project-unknown" | "project-unrestricted" | "no-rules"
    | "provider-denied" | "provider-unknown" | "accounts-denied" | "account-unrestricted"
    | "account-unavailable" | "account-id-unavailable" | "observed-account-mismatch"
    | "observed-profile-match" | "system-profile-now-mismatch" | "system-profile-now-match";
}>;

/** Compare only the labelled observation. This result never authorizes or blocks a launch. */
export function compareAgentObservation(policy: Policy, input: Readonly<{
  projectId: string | null;
  provider: string;
  account: OpenAgentRow["account"];
  accountId: string | null;
}>): AgentObservationComparison {
  let projectId: string | null;
  let provider: string;
  let account: Record<string, unknown>;
  let accountId: string | null;
  let email: string | null;
  try {
    const raw = fields(input, ["projectId", "provider", "account", "accountId"]);
    projectId = raw.projectId === null ? null : id(raw.projectId);
    provider = id(raw.provider, 128);
    accountId = raw.accountId === null ? null : id(raw.accountId, 256);
    if (accountId !== null && /[^!-~]/.test(accountId)) invalid();
    account = fields(raw.account, ["state", "email", "evidence"]);
    if (!["detected", "unavailable", "unsupported", "profile-conflict", "sign-in-required"].includes(account.state as string)) invalid();
    email = account.email === null ? null : normalizeIdentityEmail(account.email);
    if (account.state === "detected") {
      if (!email || !["last-launch", "system-profile-now", "session-profile"].includes(account.evidence as string)) invalid();
      if (account.evidence === "system-profile-now" && accountId !== null) invalid();
    } else if (account.email !== null || account.evidence !== null || accountId !== null) invalid();
  } catch { return { outcome: "unknown", reason: "input-invalid" }; }
  if (projectId === null) return { outcome: "unknown", reason: "project-unknown" };
  if (!policy.projects.length) return { outcome: "unrestricted", reason: "no-rules" };
  const project = policy.projects.find((row) => row.projectId === projectId);
  if (!project) return { outcome: "unrestricted", reason: "project-unrestricted" };
  if (!project.providers.length) return { outcome: "violation", reason: "provider-denied" };
  if (provider === "unknown" || !knownProvider(provider)) return { outcome: "unknown", reason: "provider-unknown" };
  const rule = project.providers.find((row) => row.provider === provider);
  if (!rule) return { outcome: "violation", reason: "provider-denied" };
  if (rule.accounts === "any") return { outcome: "unrestricted", reason: "account-unrestricted" };
  if (!rule.accounts.length) return { outcome: "violation", reason: "accounts-denied" };
  if (account.state !== "detected") return { outcome: "unknown", reason: "account-unavailable" };
  const matches = rule.accounts.some((selector) => "accountId" in selector
    ? accountId !== null && selector.accountId === accountId : selector.email === email);
  if (account.evidence === "system-profile-now") {
    return { outcome: "unknown", reason: matches ? "system-profile-now-match" : "system-profile-now-mismatch" };
  }
  if (matches) return { outcome: "observed-match", reason: "observed-profile-match" };
  if (accountId === null && rule.accounts.some((selector) => "accountId" in selector)) return { outcome: "unknown", reason: "account-id-unavailable" };
  return { outcome: "violation", reason: "observed-account-mismatch" };
}
