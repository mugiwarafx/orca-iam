import assert from "node:assert/strict";
import test from "node:test";
import { evaluate, parsePolicy, parsePolicyJson, POLICY_JSON_MAX_LENGTH } from "./policy.ts";

const projectId = "project-example-alpha";
const accountId = "account-example-primary";
const email = "engineer@example.org";
const launch = (identity) => ({ projectId, provider: "claude", ...(identity === undefined ? {} : { identity }) });
const policyValue = (mode = "enforce") => ({
  version: 1,
  mode,
  projects: [
    {
      projectId,
      providers: [
        { provider: "claude", accounts: [{ accountId }, { accountId: "account-example-secondary" }, { email }] },
        { provider: "codex", accounts: "any" },
        { provider: "disabled-provider", accounts: [] },
      ],
    },
    { projectId: "project-example-closed", providers: [] },
  ],
});
const withSelector = (selector) => ({
  version: 1,
  mode: "enforce",
  projects: [{ projectId, providers: [{ provider: "claude", accounts: [selector] }] }],
});
const invalidPolicy = (value) => assert.throws(() => parsePolicy(value), { name: "Error", message: "Invalid IAM policy" });

test("parsing creates a deeply immutable snapshot and normalizes only email case", () => {
  const source = policyValue();
  source.projects[0].providers[0].accounts[2].email = "Engineer@EXAMPLE.ORG";
  const policy = parsePolicy(source);
  assert.equal(policy.projects[0].providers[0].accounts[2].email, email);
  assert.equal(source.projects[0].providers[0].accounts[2].email, "Engineer@EXAMPLE.ORG");
  for (const value of [policy, policy.projects, policy.projects[0], policy.projects[0].providers,
    policy.projects[0].providers[0], policy.projects[0].providers[0].accounts,
    policy.projects[0].providers[0].accounts[0]]) {
    assert.equal(Object.isFrozen(value), true);
  }
  source.projects[0].providers[0].accounts[0].accountId = "changed-account";
  source.projects.length = 0;
  assert.deepEqual(evaluate(policy, launch({ accountId })), { effect: "allow", reason: "account-allowed" });
  assert.throws(() => { policy.projects.length = 0; }, TypeError);
});

test("policy shape is exact at every level", () => {
  const bad = [null, undefined, false, 1, "{}", [], {},
    { ...policyValue(), version: "1" }, { ...policyValue(), version: 2 },
    { ...policyValue(), mode: "disabled" }, { ...policyValue(), projects: {} },
    { ...policyValue(), projects: null }, { ...policyValue(), extra: email },
    { version: 1, mode: "enforce" }, { mode: "enforce", projects: [] },
    { version: 1, projects: [] },
    { ...policyValue(), projects: [{ projectId }] },
    { ...policyValue(), projects: [{ projectId, providers: [], extra: true }] },
    { ...policyValue(), projects: [{ projectId, providers: {} }] },
    { ...policyValue(), projects: [{ projectId, providers: [{ provider: "claude" }] }] },
    { ...policyValue(), projects: [{ projectId, providers: [{ provider: "claude", accounts: "all" }] }] },
    { ...policyValue(), projects: [{ projectId, providers: [{ provider: "claude", accounts: "any", extra: true }] }] },
    withSelector({}), withSelector({ accountId, email }), withSelector({ accountId, extra: true }),
    withSelector({ accountId: undefined }), withSelector({ email: null }), withSelector(accountId),
  ];
  for (const value of bad) invalidPolicy(value);
  assert.equal(parsePolicy({ version: 1, mode: "audit", projects: [] }).projects.length, 0);
});

test("duplicate scope rules and normalized selectors are rejected rather than merged", () => {
  const repeatedProject = policyValue();
  repeatedProject.projects.push({ projectId, providers: [] });
  invalidPolicy(repeatedProject);
  const repeatedProvider = policyValue();
  repeatedProvider.projects[0].providers.push({ provider: "claude", accounts: "any" });
  invalidPolicy(repeatedProvider);
  for (const selectors of [[{ accountId }, { accountId }], [{ email }, { email: "ENGINEER@EXAMPLE.ORG" }]]) {
    const value = policyValue();
    value.projects[0].providers[0].accounts = selectors;
    invalidPolicy(value);
  }
  const distinct = policyValue();
  distinct.projects[0].providers[0].accounts = [{ accountId: "ACCOUNT" }, { accountId: "account" }];
  assert.equal(parsePolicy(distinct).projects[0].providers[0].accounts.length, 2);
});

test("opaque IDs are bounded ASCII values without trimming, aliases or wildcard behavior", () => {
  for (const id of ["x", "a".repeat(256), "opaque:id/with+punctuation", "__proto__", "constructor", "*"]) {
    const policy = parsePolicy({ version: 1, mode: "enforce", projects: [{ projectId: id, providers: [{ provider: id, accounts: [{ accountId: id }] }] }] });
    assert.deepEqual(evaluate(policy, { projectId: id, provider: id, identity: { accountId: id } }), { effect: "allow", reason: "account-allowed" });
    assert.equal(evaluate(policy, { projectId: id, provider: "different-provider" }).effect, "deny");
  }
  for (const id of ["", "a".repeat(257), " leading", "trailing ", "a b", "a\tb", "a\nb", "a\n", "a\r\n", "\u0000", "\u007f", "\u0085", "\u00a0", "\u200b", "\u202e", "é", "😀", 1, null]) {
    invalidPolicy(withSelector({ accountId: id }));
    invalidPolicy({ version: 1, mode: "enforce", projects: [{ projectId: id, providers: [] }] });
    invalidPolicy({ version: 1, mode: "enforce", projects: [{ projectId, providers: [{ provider: id, accounts: "any" }] }] });
  }
});

test("email syntax rejects ambiguity and honors address and DNS label bounds", () => {
  const exact254 = `${"a".repeat(64)}@${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(61)}`;
  assert.equal(exact254.length, 254);
  for (const value of [email, "A.B+tag@EXAMPLE.ORG", "o'brien@example.org", `${"a".repeat(64)}@example.org`, `a@${"b".repeat(63)}.org`, exact254]) {
    assert.equal(parsePolicy(withSelector({ email: value })).projects[0].providers[0].accounts[0].email, value.toLowerCase());
  }
  for (const value of ["", "unknown", "engineer@localhost", "a..b@example.org", ".a@example.org", "a.@example.org", "a@example..org", "a@-example.org", "a@example-.org", "a@[127.0.0.1]", '"a"@example.org', " a@example.org", "a@example.org ", "a@example.org\n", "a@example.org\r\n", "a@examplé.org", "á@example.org", "a\u0000@example.org", `${"a".repeat(65)}@example.org`, `a@${"b".repeat(64)}.org`, `${exact254}d`]) {
    invalidPolicy(withSelector({ email: value }));
  }
});

test("non-JSON objects cannot smuggle fields or invoke accessors into policy parsing", () => {
  const getter = policyValue();
  Object.defineProperty(getter, "mode", { enumerable: true, get() { throw new Error(email); } });
  const symbol = policyValue();
  symbol[Symbol("unexpected")] = true;
  const hidden = policyValue();
  Object.defineProperty(hidden, "unexpected", { value: email });
  const sparse = policyValue();
  sparse.projects = new Array(1);
  const extraArray = policyValue();
  extraArray.projects.extra = email;
  const inherited = Object.assign(Object.create({ extra: email }), policyValue());
  const throwingProxy = new Proxy({}, { ownKeys() { throw new Error(email); } });
  for (const value of [getter, symbol, hidden, sparse, extraArray, inherited, throwingProxy,
    JSON.parse('{"version":1,"mode":"enforce","projects":[],"__proto__":{"mode":"audit"}}'),
    JSON.parse('{"version":1,"mode":"enforce","projects":[],"constructor":{}}')]) {
    invalidPolicy(value);
  }
  assert.equal(parsePolicy(Object.assign(Object.create(null), { version: 1, mode: "enforce", projects: [] })).mode, "enforce");
});

test("JSON text rejects repeated member names including nested and escaped names", () => {
  const duplicates = [
    '{"version":1,"version":1,"mode":"audit","projects":[]}',
    '{"version":1,"mode":"enforce","mode":"audit","projects":[]}',
    '{"version":1,"mode":"enforce","projects":[{"projectId":"restricted","providers":[]}],"projects":[]}',
    String.raw`{"version":1,"mode":"enforce","m\u006fde":"audit","projects":[]}`,
    String.raw`{"version":1,"mode":"enforce","projects":[],"pr\u006fjects":[]}`,
    '{"version":1,"mode":"enforce","projects":[{"projectId":"a","projectId":"b","providers":[]}]}',
    '{"version":1,"mode":"enforce","projects":[{"projectId":"a","providers":[{"provider":"claude","accounts":[]}],"providers":[]}]}',
    '{"version":1,"mode":"enforce","projects":[{"projectId":"a","providers":[{"provider":"disabled","provider":"claude","accounts":"any"}]}]}',
    String.raw`{"version":1,"mode":"enforce","projects":[{"projectId":"a","providers":[{"provider":"claude","accounts":[],"acc\u006funts":"any"}]}]}`,
    '{"version":1,"mode":"enforce","projects":[{"projectId":"a","providers":[{"provider":"claude","accounts":[{"accountId":"denied","accountId":"permitted"}]}]}]}',
    String.raw`{"version":1,"mode":"enforce","projects":[{"projectId":"a","providers":[{"provider":"claude","accounts":[{"email":"denied@example.org","em\u0061il":"engineer@example.org"}]}]}]}`,
  ];
  for (const text of duplicates) {
    assert.doesNotThrow(() => parsePolicy(JSON.parse(text)), "duplicates disappear before decoded-value validation");
    assert.throws(() => parsePolicyJson(text), { name: "Error", message: "Invalid IAM policy" });
  }
});

test("JSON text counting respects escaped quotes, backslashes and colons in strings", () => {
  assert.deepEqual(parsePolicyJson(JSON.stringify(policyValue())), parsePolicy(policyValue()));
  const value = {
    version: 1,
    mode: "enforce",
    projects: [{
      projectId: 'literal:"quoted"\\path:tail',
      providers: [{ provider: 'provider:"quote"\\', accounts: [{ accountId: '\\"::\\\\"tail:' }] }],
    }],
  };
  assert.deepEqual(parsePolicyJson(JSON.stringify(value)), parsePolicy(value));
  for (const text of [
    String.raw`{"vers\u0069on":1,"m\u006fde":"audit","pr\u006fjects":[]}`,
    String.raw`{"version":1,"mode":"enforce","projects":[{"projectId":"a\u003ab","providers":[{"provider":"claude","accounts":[{"accountId":"id\u0022with\u005cquotes:tail"}]}]}]}`,
  ]) {
    assert.deepEqual(parsePolicyJson(text), parsePolicy(JSON.parse(text)));
  }
});

test("JSON text has a shared exact character limit and one sanitized error", () => {
  const minimal = JSON.stringify({ version: 1, mode: "audit", projects: [] });
  assert.equal(POLICY_JSON_MAX_LENGTH, 10_000);
  assert.deepEqual(parsePolicyJson(minimal.padEnd(POLICY_JSON_MAX_LENGTH, " ")), parsePolicy(JSON.parse(minimal)));
  for (const text of [minimal.padEnd(POLICY_JSON_MAX_LENGTH + 1, " "), "", " ", "null", "{}", "{", "[]", undefined, 1,
    '{"version":1,"mode":"audit","projects":[],"canary-secret@example.org":',
    '{"version":1,"mode":"audit","projects":[],}',
  ]) {
    assert.throws(() => parsePolicyJson(text), { name: "Error", message: "Invalid IAM policy" });
  }
});

test("all policy denial branches retain their reason while audit changes only the effect", () => {
  const cases = [
    [{ projectId: null, provider: "claude" }, "project-unknown", "deny"],
    [{ projectId: "unlisted-project", provider: "claude" }, "project-unrestricted", "allow"],
    [launch(), "identity-unverified", "deny"],
    [launch({}), "identity-unverified", "deny"],
    [launch(null), "identity-invalid", "deny"],
    [launch({ accountId: "different-account" }), "account-denied", "deny"],
    [launch({ accountId }), "account-allowed", "allow"],
    [launch({ accountId: "account-example-secondary" }), "account-allowed", "allow"],
    [launch({ email: "ENGINEER@EXAMPLE.ORG" }), "account-allowed", "allow"],
    [launch({ accountId: accountId.toUpperCase() }), "account-denied", "deny"],
    [launch({ accountId: "different-account", email }), "account-allowed", "allow"],
    [launch({ accountId, email: "other@example.org" }), "account-allowed", "allow"],
    [launch({ accountId, email: "invalid" }), "identity-invalid", "deny"],
    [launch({ email, accountId: "" }), "identity-invalid", "deny"],
    [launch({ email, extra: accountId }), "identity-invalid", "deny"],
    [{ projectId, provider: "codex" }, "account-unrestricted", "allow"],
    [{ projectId, provider: "codex", identity: null }, "account-unrestricted", "allow"],
    [{ projectId, provider: "disabled-provider", identity: { accountId } }, "accounts-denied", "deny"],
    [{ projectId, provider: "unknown-provider" }, "provider-denied", "deny"],
    [{ projectId: "project-example-closed", provider: "claude" }, "provider-denied", "deny"],
    [{ projectId: "", provider: "claude" }, "input-invalid", "deny"],
  ];
  for (const mode of ["enforce", "audit"]) {
    const policy = parsePolicy(policyValue(mode));
    for (const [input, reason, effect] of cases) {
      assert.deepEqual(evaluate(policy, input), { effect: mode === "audit" && effect === "deny" ? "would-deny" : effect, reason });
    }
  }
});

test("an unknown project cannot bypass even provider-only rules and no rules is explicit", () => {
  for (const mode of ["enforce", "audit"]) {
    const empty = parsePolicy({ version: 1, mode, projects: [] });
    assert.deepEqual(evaluate(empty, { projectId: null, provider: "claude" }), { effect: "allow", reason: "no-rules" });
    const any = parsePolicy({ version: 1, mode, projects: [{ projectId, providers: [{ provider: "claude", accounts: "any" }] }] });
    assert.deepEqual(evaluate(any, { projectId: null, provider: "claude" }), { effect: mode === "audit" ? "would-deny" : "deny", reason: "project-unknown" });
  }
});

test("rules remain isolated to the exact project and provider", () => {
  const value = policyValue();
  value.projects.push({ projectId: "project-example-beta", providers: [{ provider: "claude", accounts: [{ accountId: "account-example-beta" }] }] });
  const policy = parsePolicy(value);
  assert.equal(evaluate(policy, { projectId: "project-example-beta", provider: "claude", identity: { accountId } }).reason, "account-denied");
  assert.equal(evaluate(policy, launch({ accountId: "account-example-beta" })).reason, "account-denied");
  assert.equal(evaluate(policy, { projectId, provider: "Claude", identity: { accountId } }).reason, "provider-denied");
  assert.equal(evaluate(policy, { projectId: projectId.toUpperCase(), provider: "claude" }).reason, "project-unrestricted");
});

test("malformed context and malformed supplied proof refuse with static diagnostics", () => {
  const policy = parsePolicy(policyValue());
  const canary = "canary-identity@example.org";
  for (const input of [null, undefined, {}, [], { projectId }, { projectId, provider: "" },
    { projectId: undefined, provider: "claude" }, { projectId: 1, provider: "claude" },
    { projectId: `${projectId}\n`, provider: "claude" }, { ...launch(), extra: canary },
    JSON.parse(`{"projectId":"${projectId}","provider":"claude","__proto__":{}}`)]) {
    assert.deepEqual(evaluate(policy, input), { effect: "deny", reason: "input-invalid" });
  }
  for (const identity of [[], canary, { email: undefined }, { accountId: null }, { email: `${canary}\n` },
    { accountId: "a".repeat(257) }, Object.create({ accountId }),
    Object.defineProperty({}, "accountId", { enumerable: true, get() { throw new Error(canary); } })]) {
    assert.deepEqual(evaluate(policy, launch(identity)), { effect: "deny", reason: "identity-invalid" });
  }
  assert.deepEqual(evaluate(policy, launch({ email: canary, accountId: "canary-account" })), { effect: "deny", reason: "account-denied" });
  assert.equal(JSON.stringify(evaluate(policy, launch({ email: canary }))).includes(canary), false);
});
