import type { Policy } from "./policy.ts";

export type IdentityProvider = "claude" | "codex";
export const IDENTITY_JSON_MAX_BYTES = 65_536;
export const IDENTITY_ACCOUNT_MAX_COUNT = 100;

/** A conflicting home can identify a session to warn about, but cannot supply an email. */
type ManagedHome = Readonly<{ accountId: string; home: string; loginMismatch?: true }>;

export type ConflictEmails = Readonly<{ savedEmail: string; loginEmail: string }>;

/** Private lookup metadata. Never send a roster to a panel or use the selected account as fallback. */
export type AccountRoster = Readonly<{
  provider: IdentityProvider;
  state: "ready" | "unknown";
  byAccountId: Readonly<Record<string, string>>;
  signInRequiredIds?: readonly string[];
  managedHomes: readonly ManagedHome[];
  systemEmail: string | null;
  systemHome: string | null;
  reason: "roster-ready" | "invalid-output" | "account-ambiguous";
}>;

export type SelectionReason =
  | "managed-selection"
  | "system-selection"
  | "invalid-output"
  | "account-missing"
  | "account-ambiguous"
  | "runtime-conflict"
  | "unsupported-runtime"
  | "sign-in-required"
  | "system-fallback"
  | "unsafe-system-default"
  | "system-identity-unavailable";

export type SelectedIdentity = Readonly<{
  provider: IdentityProvider;
  kind: "managed" | "system" | "unknown";
  accountId: string | null;
  email: string | null;
  reason: SelectionReason;
}>;

export type SelectionComparison = Readonly<{
  outcome: "match" | "mismatch" | "unknown" | "unrestricted" | "provider-denied";
  reason:
    | "input-invalid" | "project-unknown" | "no-rules" | "project-unrestricted"
    | "provider-denied" | "account-unrestricted" | "accounts-denied"
    | "selection-invalid" | "selection-provider-mismatch" | "selection-unavailable"
    | "account-allowed" | "account-denied";
}>;

const EMAIL = /^(?=[^@]{1,64}@)[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?![\s\S])/;
const UNKNOWN_REASONS = new Set<SelectionReason>([
  "invalid-output", "account-missing", "account-ambiguous", "runtime-conflict",
  "unsupported-runtime", "sign-in-required", "system-fallback",
  "unsafe-system-default", "system-identity-unavailable",
]);

function invalid(): never {
  throw new Error("Invalid account selection");
}

function fields(value: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) invalid();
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

function identifier(value: unknown, maximum = 256): string {
  if (typeof value !== "string" || !value.length || value.length > maximum || /[^!-~]/.test(value)) invalid();
  return value;
}

function emailAddress(value: unknown): string {
  if (typeof value !== "string" || value.length > 254 || !EMAIL.test(value)) invalid();
  return value.toLowerCase();
}

export function normalizeIdentityEmail(value: unknown): string | null {
  try { return emailAddress(value); } catch { return null; }
}

function textValue(value: unknown, maximum: number, nonempty = false): void {
  if (typeof value !== "string" || value.length > maximum || (nonempty && !value.length)
    || /[\u0000-\u001f\u007f-\u009f]/.test(value)) invalid();
}

function optionalText(value: Record<string, unknown>, key: string, maximum: number, nullable = false): void {
  if (Object.hasOwn(value, key) && !(nullable && value[key] === null)) textValue(value[key], maximum);
}

function timestamp(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) invalid();
  return value;
}

function nullableId(value: unknown): string | null {
  return value === null ? null : identifier(value);
}

function decode(text: string): unknown {
  if (typeof text !== "string" || text.length > IDENTITY_JSON_MAX_BYTES
    || new TextEncoder().encode(text).length > IDENTITY_JSON_MAX_BYTES) invalid();
  const decoded: unknown = JSON.parse(text);
  let rawMembers = 0;
  let quoted = false;
  let escaped = false;
  for (const character of text) {
    if (quoted) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') quoted = false;
    } else if (character === '"') quoted = true;
    else if (character === ":") rawMembers += 1;
  }
  let decodedMembers = 0;
  const pending: unknown[] = [decoded];
  while (pending.length) {
    const value = pending.pop();
    if (value === null || typeof value !== "object") continue;
    const children: unknown[] = Object.values(value);
    if (!Array.isArray(value)) decodedMembers += children.length;
    for (const child of children) pending.push(child);
  }
  if (rawMembers !== decodedMembers) invalid();
  return decoded;
}

type Account = {
  id: string;
  email: string;
  runtime: "host" | "wsl";
  distro: string | null;
  needsSignIn: boolean;
  loginMismatch: boolean;
  fallback: boolean;
  authenticated: boolean;
};

function account(provider: IdentityProvider, value: unknown): Account {
  const common = ["id", "email", "createdAt", "updatedAt", "lastAuthenticatedAt"];
  const raw = provider === "claude"
    ? fields(value, [...common, "authMethod"], ["displayName", "managedAuthRuntime", "wslDistro", "organizationUuid", "organizationName", "needsSignIn", "mismatchedLogin", "runsOnSystemDefault", "home"])
    : fields(value, common, ["displayName", "managedHomeRuntime", "wslDistro", "providerAccountId", "workspaceLabel", "workspaceAccountId"]);
  const id = identifier(raw.id);
  const email = emailAddress(raw.email);
  timestamp(raw.createdAt);
  timestamp(raw.updatedAt);
  const authenticatedAt = timestamp(raw.lastAuthenticatedAt);
  optionalText(raw, "displayName", 512);
  optionalText(raw, "wslDistro", 256, true);
  const runtimeKey = provider === "claude" ? "managedAuthRuntime" : "managedHomeRuntime";
  const runtime = Object.hasOwn(raw, runtimeKey) ? raw[runtimeKey] : "host";
  if (runtime !== "host" && runtime !== "wsl") invalid();
  if (provider === "claude") {
    if (raw.authMethod !== "subscription-oauth" && raw.authMethod !== "unknown") invalid();
    if (Object.hasOwn(raw, "organizationUuid")) nullableId(raw.organizationUuid);
    optionalText(raw, "organizationName", 512, true);
    if (Object.hasOwn(raw, "mismatchedLogin")) {
      // A different sign-in can never become the selected or observed identity.
      const login = fields(raw.mismatchedLogin, ["email", "organizationUuid", "organizationName"]);
      emailAddress(login.email);
      nullableId(login.organizationUuid);
      if (login.organizationName !== null) textValue(login.organizationName, 512);
    }
    if (Object.hasOwn(raw, "home")) textValue(raw.home, 4096, true);
    for (const key of ["needsSignIn", "runsOnSystemDefault"]) {
      if (Object.hasOwn(raw, key) && raw[key] !== true) invalid();
    }
  } else {
    for (const key of ["providerAccountId", "workspaceAccountId"]) {
      if (Object.hasOwn(raw, key)) nullableId(raw[key]);
    }
    optionalText(raw, "workspaceLabel", 512, true);
  }
  return {
    id, email, runtime,
    distro: typeof raw.wslDistro === "string" ? raw.wslDistro : null,
    needsSignIn: raw.needsSignIn === true,
    loginMismatch: Object.hasOwn(raw, "mismatchedLogin"),
    fallback: raw.runsOnSystemDefault === true,
    authenticated: authenticatedAt > 0 && (provider !== "claude" || raw.authMethod === "subscription-oauth"),
  };
}

function hostSelection(value: unknown): string | null {
  const raw = fields(value, ["host", "wsl"]);
  if (raw.wsl === null || typeof raw.wsl !== "object" || Array.isArray(raw.wsl)) invalid();
  const names = Object.keys(raw.wsl);
  if (names.length > IDENTITY_ACCOUNT_MAX_COUNT) invalid();
  const wsl = fields(raw.wsl, [], names);
  for (const name of names) {
    textValue(name, 256, true);
    nullableId(wsl[name]);
  }
  return nullableId(raw.host);
}

function unknown(provider: IdentityProvider, reason: SelectionReason): SelectedIdentity {
  return Object.freeze({ provider, kind: "unknown", accountId: null, email: null, reason });
}

/** A private local selection observation. It never establishes a launch identity. */
export function parseSelectedIdentityJson(provider: IdentityProvider, text: string): SelectedIdentity {
  if (provider !== "claude" && provider !== "codex") throw new Error("Invalid identity provider");
  try {
    const envelope = fields(decode(text), ["id", "ok", "result", "_meta"]);
    identifier(envelope.id);
    if (envelope.ok !== true) invalid();
    identifier(fields(envelope._meta, ["runtimeId"]).runtimeId, 4096);
    const state = provider === "claude"
      ? fields(envelope.result, ["accounts", "activeAccountId"], ["activeAccountIdsByRuntime", "systemDefaultEmail", "systemDefaultOrganizationUuid", "systemDefaultHome", "systemDefaultMayBeCopied", "systemDefaultNeedsSignIn"])
      : fields(envelope.result, ["accounts", "activeAccountId"], ["activeAccountIdsByRuntime", "systemDefault"]);
    if (!Array.isArray(state.accounts) || state.accounts.length > IDENTITY_ACCOUNT_MAX_COUNT) invalid();
    const accounts = state.accounts.map((value) => account(provider, value));
    const selected = nullableId(state.activeAccountId);
    const host = Object.hasOwn(state, "activeAccountIdsByRuntime") ? hostSelection(state.activeAccountIdsByRuntime) : selected;
    let systemEmail: string | null = null;
    let systemSafe = true;
    if (provider === "claude") {
      if (Object.hasOwn(state, "systemDefaultEmail")) systemEmail = emailAddress(state.systemDefaultEmail);
      if (Object.hasOwn(state, "systemDefaultOrganizationUuid")) identifier(state.systemDefaultOrganizationUuid);
      if (Object.hasOwn(state, "systemDefaultHome")) textValue(state.systemDefaultHome, 4096, true);
      if (Object.hasOwn(state, "systemDefaultMayBeCopied") && typeof state.systemDefaultMayBeCopied !== "boolean") invalid();
      if (Object.hasOwn(state, "systemDefaultNeedsSignIn") && state.systemDefaultNeedsSignIn !== "missing" && state.systemDefaultNeedsSignIn !== "expired") invalid();
      systemSafe = state.systemDefaultMayBeCopied !== true;
    } else if (Object.hasOwn(state, "systemDefault")) {
      const system = fields(state.systemDefault, ["hasAuth", "authKind", "email", "providerAccountId", "workspaceLabel"]);
      if (typeof system.hasAuth !== "boolean" || !["oauth", "api-key", "none"].includes(system.authKind as string)) invalid();
      if (system.email !== null) systemEmail = emailAddress(system.email);
      nullableId(system.providerAccountId);
      if (system.workspaceLabel !== null) textValue(system.workspaceLabel, 512);
      systemSafe = system.hasAuth && system.authKind === "oauth";
    }
    if (new Set(accounts.map((row) => row.id)).size !== accounts.length) return unknown(provider, "account-ambiguous");
    if (host !== selected) return unknown(provider, "runtime-conflict");
    if (selected === null) {
      if (state.systemDefaultNeedsSignIn) return unknown(provider, "sign-in-required");
      if (!systemSafe) return unknown(provider, "unsafe-system-default");
      if (!systemEmail) return unknown(provider, "system-identity-unavailable");
      return Object.freeze({ provider, kind: "system", accountId: null, email: systemEmail, reason: "system-selection" });
    }
    const row = accounts.find((row) => row.id === selected);
    if (!row) return unknown(provider, "account-missing");
    if (row.runtime === "wsl") return unknown(provider, "unsupported-runtime");
    if (row.distro !== null) return unknown(provider, "runtime-conflict");
    if (row.loginMismatch || row.needsSignIn || !row.authenticated) return unknown(provider, "sign-in-required");
    if (row.fallback) return unknown(provider, "system-fallback");
    return Object.freeze({ provider, kind: "managed", accountId: row.id, email: row.email, reason: "managed-selection" });
  } catch {
    return unknown(provider, "invalid-output");
  }
}

function validateSelection(value: unknown): SelectedIdentity {
  const raw = fields(value, ["provider", "kind", "accountId", "email", "reason"]);
  if (raw.provider !== "claude" && raw.provider !== "codex") invalid();
  if (raw.kind === "managed") {
    identifier(raw.accountId);
    emailAddress(raw.email);
    if (raw.reason !== "managed-selection") invalid();
  } else if (raw.kind === "system") {
    if (raw.accountId !== null || raw.reason !== "system-selection") invalid();
    emailAddress(raw.email);
  } else if (raw.kind !== "unknown" || raw.accountId !== null || raw.email !== null || !UNKNOWN_REASONS.has(raw.reason as SelectionReason)) invalid();
  return Object.freeze({
    provider: raw.provider,
    kind: raw.kind,
    accountId: raw.kind === "managed" ? identifier(raw.accountId) : null,
    email: raw.kind === "unknown" ? null : emailAddress(raw.email),
    reason: raw.reason,
  }) as SelectedIdentity;
}

/** Revalidate an adapter result before private display, independently of the policy outcome. */
export function validateSelectedIdentity(provider: IdentityProvider, value: unknown): SelectedIdentity {
  if (provider !== "claude" && provider !== "codex") throw new Error("Invalid identity provider");
  try {
    const selected = validateSelection(value);
    if (selected.provider !== provider) invalid();
    return selected;
  } catch {
    return unknown(provider, "invalid-output");
  }
}

/** Read private profile metadata without resolving or falling back to the active selection. */
export function parseAccountRosterJson(provider: IdentityProvider, text: string): AccountRoster {
  return parseRosterResponse(provider, text).roster;
}

/** Only a reveal request collects the pair. Never put either address on the roster. */
export function parseRosterResponse(provider: IdentityProvider, text: string, includeConflicts = false): {
  roster: AccountRoster;
  conflicts?: ReadonlyMap<string, ConflictEmails>;
} {
  if (provider !== "claude" && provider !== "codex") throw new Error("Invalid identity provider");
  const empty = (reason: "invalid-output" | "account-ambiguous"): AccountRoster => Object.freeze({
    provider, state: "unknown", byAccountId: Object.freeze(Object.create(null)),
    managedHomes: Object.freeze([]), systemEmail: null, systemHome: null, reason,
  });
  try {
    // Reuse the strict bounded envelope validation, not its selected-account result.
    const checked = parseSelectedIdentityJson(provider, text);
    if (checked.reason === "invalid-output" || checked.reason === "account-ambiguous") return { roster: empty(checked.reason) };
    const state = (JSON.parse(text) as { result: Record<string, unknown> }).result;
    const byAccountId: Record<string, string> = Object.create(null);
    const managedHomes: ManagedHome[] = [];
    const signInRequiredIds: string[] = [];
    const conflicts = includeConflicts && provider === "claude" ? new Map<string, ConflictEmails>() : null;
    for (const value of state.accounts as unknown[]) {
      const row = account(provider, value);
      if (row.runtime !== "host" || row.distro !== null) continue;
      const home = (value as Record<string, unknown>).home;
      if (row.loginMismatch) {
        if (typeof home === "string" && !row.fallback) {
          managedHomes.push(Object.freeze({ accountId: row.id, home, loginMismatch: true }));
          if (conflicts) {
            const login = (value as { mismatchedLogin: { email: string } }).mismatchedLogin;
            conflicts.set(row.id, Object.freeze({ savedEmail: row.email, loginEmail: emailAddress(login.email) }));
          }
        }
        continue;
      }
      if (provider === "claude" && (row.needsSignIn || !row.authenticated)) {
        signInRequiredIds.push(row.id);
        continue;
      }
      byAccountId[row.id] = row.email;
      if (provider === "claude" && typeof home === "string" && !row.fallback) {
        managedHomes.push(Object.freeze({ accountId: row.id, home }));
      }
    }
    let systemEmail: string | null = null;
    let systemHome: string | null = null;
    if (provider === "claude" && !state.systemDefaultNeedsSignIn && state.systemDefaultMayBeCopied !== true) {
      if (typeof state.systemDefaultEmail === "string") systemEmail = emailAddress(state.systemDefaultEmail);
      if (typeof state.systemDefaultHome === "string") systemHome = state.systemDefaultHome;
    } else if (provider === "codex" && state.systemDefault) {
      const system = state.systemDefault as Record<string, unknown>;
      if (system.hasAuth === true && system.authKind === "oauth" && typeof system.email === "string") {
        systemEmail = emailAddress(system.email);
      }
    }
    const roster: AccountRoster = Object.freeze({ provider, state: "ready", byAccountId: Object.freeze(byAccountId),
      ...(signInRequiredIds.length ? { signInRequiredIds: Object.freeze(signInRequiredIds) } : {}),
      managedHomes: Object.freeze(managedHomes), systemEmail, systemHome, reason: "roster-ready" });
    return conflicts?.size ? { roster, conflicts } : { roster };
  } catch {
    return { roster: empty("invalid-output") };
  }
}

/** Compare an observed selection with account rules. The result cannot authorize a launch. */
export function compareSelectedIdentity(
  policy: Policy,
  input: Readonly<{ projectId: string | null; provider: IdentityProvider }>,
  selection: SelectedIdentity,
): SelectionComparison {
  let projectId: string | null;
  let provider: IdentityProvider;
  try {
    const context = fields(input, ["projectId", "provider"]);
    projectId = context.projectId === null ? null : identifier(context.projectId);
    if (context.provider !== "claude" && context.provider !== "codex") invalid();
    provider = context.provider;
  } catch {
    return { outcome: "unknown", reason: "input-invalid" };
  }
  if (projectId === null) return { outcome: "unknown", reason: "project-unknown" };
  if (policy.projects.length === 0) return { outcome: "unrestricted", reason: "no-rules" };
  const project = policy.projects.find((rule) => rule.projectId === projectId);
  if (!project) return { outcome: "unrestricted", reason: "project-unrestricted" };
  const rule = project.providers.find((rule) => rule.provider === provider);
  if (!rule) return { outcome: "provider-denied", reason: "provider-denied" };
  if (rule.accounts === "any") return { outcome: "unrestricted", reason: "account-unrestricted" };
  if (!rule.accounts.length) return { outcome: "mismatch", reason: "accounts-denied" };
  let selected: SelectedIdentity;
  try {
    selected = validateSelection(selection);
  } catch {
    return { outcome: "unknown", reason: "selection-invalid" };
  }
  if (selected.provider !== provider) return { outcome: "unknown", reason: "selection-provider-mismatch" };
  if (selected.kind === "unknown") return { outcome: "unknown", reason: "selection-unavailable" };
  const matches = rule.accounts.some((selector) => "accountId" in selector
    ? selected.kind === "managed" && selector.accountId === selected.accountId
    : selector.email === selected.email);
  return matches ? { outcome: "match", reason: "account-allowed" } : { outcome: "mismatch", reason: "account-denied" };
}
