import assert from "node:assert/strict";
import test from "node:test";
import { evaluate, parsePolicy } from "./policy.ts";
import {
  compareSelectedIdentity, parseSelectedIdentityJson, validateSelectedIdentity,
  parseAccountRosterJson, parseRosterResponse,
  IDENTITY_ACCOUNT_MAX_COUNT, IDENTITY_JSON_MAX_BYTES,
} from "./identity.ts";

const projectId = "project-example";
const accountId = "managed-example-primary";
const email = "engineer@example.org";
const row = (provider, extra = {}) => ({
  id: accountId, email: "Engineer@EXAMPLE.ORG", createdAt: 1, updatedAt: 2, lastAuthenticatedAt: 2,
  ...(provider === "claude" ? { authMethod: "subscription-oauth", managedAuthRuntime: "host" }
    : { managedHomeRuntime: "host", providerAccountId: "provider-example", workspaceAccountId: "workspace-example" }),
  wslDistro: null, ...extra,
});
const envelope = (provider, extra = {}) => ({
  id: "request-example", ok: true, _meta: { runtimeId: "runtime-example" },
  result: { accounts: [row(provider)], activeAccountId: accountId, activeAccountIdsByRuntime: { host: accountId, wsl: {} }, ...extra },
});
const observation = (provider = "claude", extra = {}) => parseSelectedIdentityJson(provider, JSON.stringify(envelope(provider, extra)));
const system = (provider, extra = {}) => observation(provider, {
  activeAccountId: null, activeAccountIdsByRuntime: { host: null, wsl: {} },
  ...(provider === "claude" ? { systemDefaultEmail: "Engineer@EXAMPLE.ORG" }
    : { systemDefault: { hasAuth: true, authKind: "oauth", email: "Engineer@EXAMPLE.ORG", providerAccountId: "provider-example", workspaceLabel: "example workspace" } }),
  ...extra,
});
const policy = (accounts = [{ accountId }], mode = "enforce") => parsePolicy({
  version: 1, mode,
  projects: [{ projectId, providers: [{ provider: "claude", accounts }, { provider: "codex", accounts }] }],
});
const context = (provider = "claude") => ({ projectId, provider });
const unknown = (value, reason) => {
  assert.equal(value.kind, "unknown");
  assert.equal(value.accountId, null);
  assert.equal(value.email, null);
  assert.equal(value.reason, reason);
};

test("provider-specific snapshots project only immutable managed IDs and normalized emails", () => {
  for (const provider of ["claude", "codex"]) {
    const value = envelope(provider);
    Object.assign(value.result.accounts[0], provider === "claude"
      ? { displayName: "Private example label", organizationName: "Example organization", organizationUuid: "organization-example", home: "/synthetic/profile" }
      : { displayName: "Private example label", workspaceLabel: "Private example workspace" });
    const selected = parseSelectedIdentityJson(provider, JSON.stringify(value));
    assert.deepEqual(selected, { provider, kind: "managed", accountId, email, reason: "managed-selection" });
    assert.equal(Object.isFrozen(selected), true);
    assert.deepEqual(Object.keys(selected).sort(), ["accountId", "email", "kind", "provider", "reason"]);
    const text = JSON.stringify(selected);
    for (const secret of ["Private", "organization-example", "/synthetic/profile", "provider-example", "workspace-example"]) assert.equal(text.includes(secret), false);
  }
});

test("host selection refuses missing, duplicate, conflicting and unsupported-runtime records", () => {
  for (const provider of ["claude", "codex"]) {
    unknown(observation(provider, { accounts: [] }), "account-missing");
    unknown(observation(provider, { accounts: [row(provider), row(provider, { email: "different@example.org" })] }), "account-ambiguous");
    unknown(observation(provider, { activeAccountIdsByRuntime: { host: null, wsl: {} } }), "runtime-conflict");
    unknown(observation(provider, { accounts: [row(provider, { [provider === "claude" ? "managedAuthRuntime" : "managedHomeRuntime"]: "wsl", wslDistro: "Example" })] }), "unsupported-runtime");
    unknown(observation(provider, { accounts: [row(provider, { wslDistro: "Example" })] }), "runtime-conflict");
    unknown(observation(provider, { accounts: [row(provider, { lastAuthenticatedAt: 0 })] }), "sign-in-required");
    const other = row(provider, { id: "managed-example-secondary", email });
    assert.equal(observation(provider, { accounts: [row(provider), other] }).accountId, accountId, "duplicate emails do not replace an exact selected ID");
    const old = envelope(provider);
    delete old.result.activeAccountIdsByRuntime;
    assert.equal(parseSelectedIdentityJson(provider, JSON.stringify(old)).kind, "managed");
  }
  unknown(observation("claude", { accounts: [row("claude", { needsSignIn: true })] }), "sign-in-required");
  unknown(observation("claude", { accounts: [row("claude", { runsOnSystemDefault: true })] }), "system-fallback");
  unknown(observation("claude", { accounts: [row("claude", { authMethod: "unknown" })] }), "sign-in-required");
});

test("system defaults expose only safe host email and never a managed or provider ID", () => {
  for (const provider of ["claude", "codex"]) {
    assert.deepEqual(system(provider), { provider, kind: "system", accountId: null, email, reason: "system-selection" });
    unknown(system(provider, provider === "claude" ? { systemDefaultEmail: undefined } : { systemDefault: undefined }), "system-identity-unavailable");
  }
  unknown(system("claude", { systemDefaultMayBeCopied: true }), "unsafe-system-default");
  for (const condition of ["missing", "expired"]) {
    unknown(system("claude", { systemDefaultNeedsSignIn: condition }), "sign-in-required");
    assert.equal(observation("claude", { systemDefaultNeedsSignIn: condition }).kind, "managed");
  }
  for (const [hasAuth, authKind] of [[false, "none"], [true, "api-key"], [false, "oauth"]]) {
    unknown(system("codex", { systemDefault: { hasAuth, authKind, email, providerAccountId: "provider-example", workspaceLabel: null } }), "unsafe-system-default");
  }
  unknown(system("codex", { systemDefault: { hasAuth: true, authKind: "oauth", email: null, providerAccountId: null, workspaceLabel: null } }), "system-identity-unavailable");
});

test("raw JSON is exact, duplicate-safe and bound to the requested provider shape", () => {
  const valid = JSON.stringify(envelope("claude"));
  const duplicate = valid.replace('"activeAccountId":', '"activeAccountId":null,"activeAccountId":');
  const escapedDuplicate = valid.replace('"email":', String.raw`"em\u0061il":"denied@example.org","email":`);
  for (const text of [duplicate, escapedDuplicate,
    valid.replace('"runtimeId":', '"runtimeId":"discarded","runtimeId":'),
    '{"ok":true,"result":{}}', "[]", "null", "{", `${valid}\ncanary-raw-private`,
  ]) unknown(parseSelectedIdentityJson("claude", text), "invalid-output");
  for (const [provider, wrong] of [["claude", "codex"], ["codex", "claude"]]) {
    unknown(parseSelectedIdentityJson(provider, JSON.stringify(envelope(wrong))), "invalid-output");
  }
  const tricky = envelope("claude");
  tricky.result.accounts[0].displayName = 'literal:"quoted"\\backslash:tail';
  assert.equal(parseSelectedIdentityJson("claude", JSON.stringify(tricky)).kind, "managed");
  const unknownKey = envelope("claude");
  unknownKey.result.accounts[0].token = "synthetic-private-canary";
  unknown(parseSelectedIdentityJson("claude", JSON.stringify(unknownKey)), "invalid-output");
});

test("identity size and roster limits are shared exact bounds including UTF-8 bytes", () => {
  assert.equal(IDENTITY_JSON_MAX_BYTES, 65_536);
  assert.equal(IDENTITY_ACCOUNT_MAX_COUNT, 100);
  const text = JSON.stringify(envelope("claude"));
  assert.equal(parseSelectedIdentityJson("claude", text.padEnd(IDENTITY_JSON_MAX_BYTES, " ")).kind, "managed");
  unknown(parseSelectedIdentityJson("claude", text.padEnd(IDENTITY_JSON_MAX_BYTES + 1, " ")), "invalid-output");
  const accounts = Array.from({ length: IDENTITY_ACCOUNT_MAX_COUNT }, (_, index) => row("claude", { id: index ? `managed-example-${index}` : accountId }));
  assert.equal(observation("claude", { accounts }).kind, "managed");
  unknown(observation("claude", { accounts: [...accounts, row("claude", { id: "one-too-many" })] }), "invalid-output");
  const multibyte = JSON.stringify(envelope("claude", { accounts: accounts.map((value) => ({ ...value, displayName: "é".repeat(256) })) }));
  assert(multibyte.length < IDENTITY_JSON_MAX_BYTES);
  assert(Buffer.byteLength(multibyte, "utf8") > IDENTITY_JSON_MAX_BYTES);
  unknown(parseSelectedIdentityJson("claude", multibyte), "invalid-output");
});

test("IDs and emails use the same safe matching syntax as policy selectors", () => {
  for (const provider of ["claude", "codex"]) {
    for (const invalid of ["", "a".repeat(257), " leading", "trailing ", "a\n", "a\u0000b", "é", null, 1]) {
      unknown(observation(provider, { accounts: [row(provider, { id: invalid })] }), "invalid-output");
      unknown(observation(provider, { accounts: [row(provider, { email: invalid })] }), "invalid-output");
    }
    for (const invalid of ["a..b@example.org", "a@example.org\n", "a@localhost", "a@[127.0.0.1]"]) {
      unknown(observation(provider, { accounts: [row(provider, { email: invalid })] }), "invalid-output");
    }
  }
});

test("advisory comparison preserves policy semantics without producing launch permission", () => {
  for (const provider of ["claude", "codex"]) {
    const selected = observation(provider);
    for (const mode of ["audit", "enforce"]) {
      assert.deepEqual(compareSelectedIdentity(policy([{ accountId }], mode), context(provider), selected), { outcome: "match", reason: "account-allowed" });
      assert.deepEqual(compareSelectedIdentity(policy([{ email: "ENGINEER@EXAMPLE.ORG" }], mode), context(provider), selected), { outcome: "match", reason: "account-allowed" });
      assert.deepEqual(compareSelectedIdentity(policy([{ accountId: "different" }], mode), context(provider), selected), { outcome: "mismatch", reason: "account-denied" });
      assert.deepEqual(compareSelectedIdentity(policy([], mode), context(provider), selected), { outcome: "mismatch", reason: "accounts-denied" });
      assert.deepEqual(compareSelectedIdentity(policy("any", mode), context(provider), selected), { outcome: "unrestricted", reason: "account-unrestricted" });
    }
    assert.deepEqual(evaluate(policy(), { ...context(provider), identity: selected }), { effect: "deny", reason: "identity-invalid" });
    assert.deepEqual(evaluate(policy(), context(provider)), { effect: "deny", reason: "identity-unverified" });
    assert.equal(compareSelectedIdentity(policy([{ accountId: accountId.toUpperCase() }]), context(provider), selected).outcome, "mismatch");
    for (const foreignId of ["provider-example", "workspace-example"]) {
      assert.equal(compareSelectedIdentity(policy([{ accountId: foreignId }]), context(provider), selected).outcome, "mismatch");
      assert.equal(compareSelectedIdentity(policy([{ accountId: foreignId }]), context(provider), system(provider)).outcome, "mismatch");
    }
    assert.equal(compareSelectedIdentity(policy([{ email }]), context(provider), system(provider)).outcome, "match");
  }
  const selected = observation();
  assert.deepEqual(compareSelectedIdentity(policy(), { projectId: null, provider: "claude" }, selected), { outcome: "unknown", reason: "project-unknown" });
  assert.deepEqual(compareSelectedIdentity(policy(), { projectId: "unlisted", provider: "claude" }, selected), { outcome: "unrestricted", reason: "project-unrestricted" });
  assert.deepEqual(compareSelectedIdentity(parsePolicy({ version: 1, mode: "audit", projects: [] }), context(), selected), { outcome: "unrestricted", reason: "no-rules" });
  assert.deepEqual(compareSelectedIdentity(parsePolicy({ version: 1, mode: "audit", projects: [{ projectId, providers: [] }] }), context(), selected), { outcome: "provider-denied", reason: "provider-denied" });
});

test("malformed or cross-provider observations yield fixed private-safe comparison diagnostics", () => {
  const selected = observation();
  const canary = "canary-private@example.org";
  for (const invalid of [null, {}, { ...selected, extra: canary }, { ...selected, email: `${canary}\n` },
    { ...selected, reason: canary }, { ...system("claude"), accountId },
    Object.defineProperty({}, "provider", { enumerable: true, get() { throw new Error(canary); } })]) {
    assert.deepEqual(compareSelectedIdentity(policy(), context(), invalid), { outcome: "unknown", reason: "selection-invalid" });
  }
  assert.deepEqual(compareSelectedIdentity(policy(), context(), observation("codex")), { outcome: "unknown", reason: "selection-provider-mismatch" });
  assert.deepEqual(compareSelectedIdentity(policy(), context(), parseSelectedIdentityJson("claude", "{")), { outcome: "unknown", reason: "selection-unavailable" });
  for (const input of [null, {}, { projectId, provider: "other" }, { ...context(), extra: canary }]) {
    assert.deepEqual(compareSelectedIdentity(policy(), input, selected), { outcome: "unknown", reason: "input-invalid" });
  }
  assert.throws(() => parseSelectedIdentityJson(canary, "{}"), { message: "Invalid identity provider" });
});

test("private display validation strips unsafe adapter results even when a policy has no rules", () => {
  const empty = parsePolicy({ version: 1, mode: "audit", projects: [] });
  const selected = observation();
  const canary = "canary-private@example.org";
  for (const value of [null, {}, { ...selected, extra: canary }, { ...selected, provider: "codex" },
    { ...selected, email: `${canary}\n` }, { ...selected, reason: canary }]) {
    const safe = validateSelectedIdentity("claude", value);
    unknown(safe, "invalid-output");
    assert.equal(JSON.stringify(safe).includes(canary), false);
    assert.deepEqual(compareSelectedIdentity(empty, context(), safe), { outcome: "unrestricted", reason: "no-rules" });
  }
  const projected = validateSelectedIdentity("claude", { ...selected, email: "ENGINEER@EXAMPLE.ORG" });
  assert.deepEqual(projected, selected);
  assert.notEqual(projected, selected);
  assert.equal(Object.isFrozen(projected), true);
});

test("a mismatched Claude login never supplies either email or overrides a healthy profile", () => {
  const mismatchedLogin = { email: "foreign@example.org", organizationUuid: "foreign-id", organizationName: "Foreign name" };
  const home = "/synthetic/claude-profiles/conflicting/home";
  const conflict = row("claude", { id: "conflicting", email: "saved@example.org", home, needsSignIn: true, mismatchedLogin });
  const accounts = [conflict, row("claude")];
  const text = JSON.stringify(envelope("claude", { accounts }));
  assert.equal(parseSelectedIdentityJson("claude", text).email, email);
  const roster = parseAccountRosterJson("claude", text);
  assert.equal(roster.state, "ready");
  assert.deepEqual(Object.keys(roster.byAccountId), [accountId]);
  assert.deepEqual(roster.managedHomes, [{ accountId: "conflicting", home, loginMismatch: true }]);
  assert.doesNotMatch(JSON.stringify(roster), /saved@example|foreign/i);
  assert.deepEqual(parseRosterResponse("claude", text), { roster });
  const preview = parseRosterResponse("claude", text, true);
  assert.deepEqual(preview.roster, roster);
  assert.deepEqual([...preview.conflicts], [["conflicting", {
    savedEmail: "saved@example.org", loginEmail: "foreign@example.org"
  }]]);
  for (const rows of [[conflict, conflict], [{ ...conflict, home: undefined }],
    [{ ...conflict, managedAuthRuntime: "wsl", wslDistro: "Example" }]]) {
    const input = JSON.stringify(envelope("claude", { accounts: rows }));
    assert.equal(parseRosterResponse("claude", input, true).conflicts, undefined);
  }
  for (const needsSignIn of [true, undefined]) {
    unknown(observation("claude", { accounts: [row("claude", { mismatchedLogin, needsSignIn })] }), "sign-in-required");
  }
  const nullable = { email: "different@example.org", organizationUuid: null, organizationName: null };
  unknown(observation("claude", { accounts: [row("claude", { mismatchedLogin: nullable })] }), "sign-in-required");
  unknown(observation("codex", { accounts: [row("codex", { mismatchedLogin })] }), "invalid-output");
  for (const invalid of [null, false, {}, { ...mismatchedLogin, extra: "unexpected" },
    { ...mismatchedLogin, email: "bad" }, { ...mismatchedLogin, organizationName: 1 },
    { ...mismatchedLogin, organizationUuid: [] }]) {
    const malformed = JSON.stringify(envelope("claude", { accounts: [row("claude"), { ...conflict, mismatchedLogin: invalid }] }));
    assert.equal(parseAccountRosterJson("claude", malformed).state, "unknown");
    assert.equal(parseRosterResponse("claude", malformed, true).conflicts, undefined);
  }
});

test("private rosters resolve all exact host IDs and safe system metadata independently of selected choice", () => {
  const value = envelope("claude", { activeAccountId: "not-in-roster", systemDefaultEmail: "system@example.org", systemDefaultHome: "/synthetic/system" });
  value.result.accounts[0].home = "/synthetic/claude-profiles/managed-example-primary/home";
  value.result.accounts.push(row("claude", { id: "other-account", email: "other@example.org" }));
  const result = parseAccountRosterJson("claude", JSON.stringify(value));
  assert.equal(result.state, "ready");
  assert.equal(result.byAccountId[accountId], email);
  assert.equal(result.byAccountId["other-account"], "other@example.org");
  assert.equal(result.byAccountId["not-in-roster"], undefined);
  assert.equal(result.systemEmail, "system@example.org");
  assert.deepEqual(result.managedHomes, [{ accountId, home: "/synthetic/claude-profiles/managed-example-primary/home" }]);
  assert.equal(Object.getPrototypeOf(result.byAccountId), null);
  assert.equal(Object.isFrozen(result.byAccountId), true);
  const duplicate = envelope("claude", { accounts: [row("claude"), row("claude")] });
  assert.equal(parseAccountRosterJson("claude", JSON.stringify(duplicate)).state, "unknown");
});
