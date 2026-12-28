import assert from "node:assert/strict";
import test from "node:test";
import { projectOpenAgents, compareAgentObservation, parseConflictTarget, revealConflict } from "./agents.ts";
import { parseAccountRosterJson } from "./identity.ts";
import { parsePolicy } from "./policy.ts";

const workspace = (id, projectId = "project-example", extra = {}) => ({ id, projectId, kind: "worktree", name: `Workspace ${id}`, path: `/synthetic/${id}`, branch: "main", hostId: "local", ...extra });
const agent = (terminalId, extra = {}) => ({ terminalId, title: "Review policy changes", agent: "claude", state: "working", stateStartedAt: 1, sessionId: `session-${terminalId}`, ...extra });
const batch = (workspaceId, agents) => ({ workspaceId, agents: { agents }, terminals: { terminals: agents.filter((row) => row.terminalId).map((row) => ({ id: row.terminalId, title: "Terminal title" })), truncated: false } });
const input = () => ({ context: { workspaceId: "alpha", branch: "main", displayName: "Current workspace", terminals: [] }, workspaces: { workspaces: [workspace("alpha"), workspace("beta"), workspace("outside", "other-project"), workspace("remote", "project-example", { hostId: "ssh:example" })], truncated: false }, batches: [batch("alpha", [agent("one")]), batch("beta", [agent("two")])] });
const roster = (provider = "claude", extra = {}) => parseAccountRosterJson(provider, JSON.stringify({ id: "request", ok: true, _meta: { runtimeId: "runtime" }, result: {
  accounts: [{ id: "account-example", email: "Engineer@EXAMPLE.ORG", createdAt: 1, updatedAt: 2, lastAuthenticatedAt: 2, ...(provider === "claude" ? { authMethod: "subscription-oauth", managedAuthRuntime: "host", home: "/synthetic/claude-profiles/account-example/home" } : { managedHomeRuntime: "host" }) }], activeAccountId: "account-example", ...extra,
} }));
const native = (extra = {}) => ({ workspaceId: "alpha", rowId: "native-tab", sessionId: "native-session", provider: "claude", title: "Design access rules", account: { kind: "managed", accountId: "account-example", evidence: "acquired-receipt", owner: "live" }, ...extra });
const observed = (email, evidence = "session-profile") => ({ state: "detected", email, evidence });
const policy = (accounts, providers = [{ provider: "claude", accounts }]) => parsePolicy({ version: 1, mode: "enforce", projects: [{ projectId: "project-example", providers }] });

test("only exact local project workspaces enter the private projection", () => {
  const value = input();
  value.batches.push(batch("outside", [agent("private-outside")]), batch("remote", [agent("private-remote")]));
  const projected = projectOpenAgents(value);
  assert.equal(projected.state, "ready");
  assert.deepEqual(projected.rows.map((row) => row.details.terminalId), ["one", "two"]);
  assert.deepEqual(projected.rows.map((row) => row.currentWorkspace), [true, false]);
  assert(projected.rows.every((row) => row.active === null));
  for (const marker of ["/synthetic/", "private-outside", "private-remote"]) assert(!JSON.stringify(projected).includes(marker));
  const unproven = input();
  unproven.workspaces.workspaces[0].hostId = null;
  assert.equal(projectOpenAgents(unproven).reason, "scope-unknown");
  const duplicate = input(); duplicate.workspaces.workspaces.push(workspace("alpha", "other-project"));
  assert.equal(projectOpenAgents(duplicate).reason, "scope-unknown");
});

test("real titles win, IDs are details only, split sessions stay separate and duplicate terminals do not", () => {
  const value = input();
  value.batches[0] = batch("alpha", [agent("one", { sessionId: "shared-session" }), agent("split", { sessionId: "shared-session", title: null })]);
  const projected = projectOpenAgents({ ...value, activeTerminalId: "split" });
  assert.equal(projected.rows.length, 3);
  assert.equal(projected.rows[0].title, "Review policy changes");
  assert.equal(projected.rows[1].title, "Terminal title");
  assert.equal(projected.rows[1].active, true);
  assert.equal(projected.rows[0].active, false);
  const uuid = "11111111-1111-4111-8111-111111111111";
  const fallback = input(); fallback.batches[0] = batch("alpha", [agent("one", { title: uuid, sessionId: uuid })]);
  fallback.batches[0].terminals.terminals[0].title = uuid;
  assert.equal(projectOpenAgents(fallback).rows[0].title, "Workspace alpha");
  const conflict = input(); conflict.batches[0].agents.agents.push(agent("one", { sessionId: "different-session" }));
  assert.equal(projectOpenAgents(conflict).rows.some((row) => row.details.terminalId === "one"), false);
});

test("missing batches, truncated inventories and unlisted terminals are explicit partial results", () => {
  const value = input(); value.batches.pop(); value.batches[0].terminals.truncated = true;
  value.batches[0].agents.agents.push(agent("not-listed"));
  const projected = projectOpenAgents(value);
  assert.equal(projected.partial, true);
  assert.equal(projected.rows.length, 1);
  assert.equal(projectOpenAgents({ ...input(), batches: [] }).currentWorkspaceLabel, "Current workspace");
  assert.equal(projectOpenAgents({ ...input(), extra: "canary" }).reason, "invalid-input");
});

test("unlinked statuses are a scoped count and do not make a complete terminal/native list partial", () => {
  const value = input();
  value.workspaces.workspaces = [workspace("alpha"), workspace("outside", "other-project")];
  const linked = Array.from({ length: 8 }, (_, index) => agent(`terminal-${index}`, { title: `Conversation ${index + 1}` }));
  value.batches = [
    batch("alpha", [...linked, agent(null, { title: "unlinked-private-canary", sessionId: "unlinked-session-canary" })]),
    batch("outside", [agent(null, { title: "out-of-scope-private-canary" })]),
  ];
  value.nativeRows = [native({ provider: "codex" })];
  const projected = projectOpenAgents(value);
  assert.equal(projected.rows.length, 9);
  assert.equal(projected.partial, false);
  assert.equal(projected.unlinkedStatuses, 1);
  assert.equal(JSON.stringify(projected).includes("canary"), false);
  assert.equal(projectOpenAgents(input()).unlinkedStatuses, undefined);
});

test("unlinked status counts do not hide truncation or a present terminal ID missing from inventory", () => {
  for (const truncated of [false, true]) {
    const value = input();
    value.batches[0].agents.agents.push(agent(null));
    if (truncated) value.batches[0].terminals.truncated = true;
    else value.batches[0].agents.agents.push(agent("missing-terminal"));
    const projected = projectOpenAgents(value);
    assert.equal(projected.unlinkedStatuses, 1);
    assert.equal(projected.partial, true);
  }
  const malformed = input();
  malformed.batches[0].agents.agents.push(agent(undefined));
  const projected = projectOpenAgents(malformed);
  assert.equal(projected.unlinkedStatuses, undefined);
  assert.equal(projected.partial, true);
});

test("the focused workspace survives the project workspace cap even at the end of the catalog", () => {
  const value = input();
  value.workspaces.workspaces = [...Array.from({ length: 35 }, (_, index) => workspace(`other-${index}`)), workspace("alpha")];
  value.batches = [batch("alpha", [agent("one")])];
  const projected = projectOpenAgents(value);
  assert.equal(projected.partial, true);
  assert.equal(projected.rows[0].currentWorkspace, true);
  assert.equal(projected.rows[0].details.terminalId, "one");
});

test("native last launch and system profile observations use exact roster sources without selection fallback", () => {
  const value = input(); value.nativeRows = [native(), native({ rowId: "system-tab", provider: "codex", title: "Check renderer", account: { kind: "system", accountId: null, evidence: "launch-record", owner: "saved" } })];
  const claude = roster("claude", { activeAccountId: null, systemDefaultEmail: "other@example.org" });
  const codex = roster("codex", { systemDefault: { hasAuth: true, authKind: "oauth", email: "system@example.org", providerAccountId: null, workspaceLabel: null } });
  const projected = projectOpenAgents({ ...value, rosters: [claude, codex] });
  const nativeRows = projected.rows.filter((row) => row.surface === "native");
  assert.deepEqual(nativeRows[0].account, observed("engineer@example.org", "last-launch"));
  assert.equal(nativeRows[0].details.accountId, "account-example");
  assert.deepEqual(nativeRows[1].account, observed("system@example.org", "system-profile-now"));
  assert.equal(nativeRows[1].details.accountId, null);
  const missing = projectOpenAgents({ ...value, nativeRows: [native({ account: { kind: "managed", accountId: "not-in-roster", evidence: "acquired-receipt", owner: "live" } })], rosters: [claude] });
  assert.equal(missing.rows.at(-1).account.state, "unavailable");
  assert.equal(projectOpenAgents(value).rows.at(-1).account.email, null);
});

test("Claude session profile matches require exact workspace, terminal, session and roster email", () => {
  const claim = { workspaceId: "alpha", terminalId: "one", sessionId: "session-one", provider: "claude", email: "engineer@example.org", accountId: "account-example", source: "session-profile" };
  const result = projectOpenAgents({ ...input(), rosters: [roster()], sessionProfiles: [claim] });
  assert.deepEqual(result.rows[0].account, observed("engineer@example.org"));
  for (const changed of [{ workspaceId: "beta" }, { terminalId: "two" }, { sessionId: "other" }, { email: "other@example.org" }]) {
    const projected = projectOpenAgents({ ...input(), rosters: [roster()], sessionProfiles: [{ ...claim, ...changed }] });
    assert.equal(projected.rows[0].account.state, "unavailable");
  }
  const collision = projectOpenAgents({ ...input(), rosters: [roster()], sessionProfiles: [claim, { ...claim }] });
  assert.equal(collision.rows[0].account.state, "unavailable");
});

test("a Claude login conflict is scoped to its terminal or native account and never satisfies an allowlist", () => {
  const conflict = { accountId: "account-example", home: "/synthetic/claude-profiles/account-example/home", loginMismatch: true };
  const blocked = { ...roster(), byAccountId: {}, managedHomes: [conflict] };
  const claim = { workspaceId: "alpha", terminalId: "one", sessionId: "session-one", provider: "claude", email: null, accountId: conflict.accountId, source: "profile-conflict" };
  const render = (claims, accounts = blocked) => projectOpenAgents({ ...input(), rosters: [accounts], nativeRows: [native()], sessionProfiles: claims });
  const snapshot = render([claim]);
  assert.deepEqual(snapshot.rows.map((row) => row.account.state), ["profile-conflict", "unavailable", "profile-conflict"]);
  assert(snapshot.rows.every((row) => row.account.email === null && row.details.accountId === null));
  assert.doesNotMatch(JSON.stringify(snapshot), /account-example|synthetic|@example/);
  const observed = compareAgentObservation(policy([{ accountId: conflict.accountId }]), {
    projectId: "project-example", account: snapshot.rows[0].account, provider: "claude", accountId: null
  });
  assert.equal(observed.outcome, "unknown");
  assert.equal(render([claim], roster()).rows[0].account.state, "unavailable");
  for (const changed of [{ workspaceId: "beta" }, { terminalId: "two" }, { sessionId: "other" },
    { email: "foreign@example.org" }, { source: "session-profile", email: "saved@example.org" }]) {
    assert.equal(render([{ ...claim, ...changed }]).rows[0].account.state, "unavailable");
  }
  assert.equal(render([claim, claim]).rows[0].account.state, "unavailable");
  const target = { sessionId: claim.sessionId, terminalId: "one", tabId: null };
  const emails = { savedEmail: "saved@example.org", loginEmail: "different@example.org" };
  const details = new Map([[claim.accountId, emails]]);
  assert.deepEqual(parseConflictTarget(target), target);
  for (const invalid of [null, {}, { ...target, sessionId: "" }, { ...target, terminalId: null },
    { ...target, tabId: "native-tab" }, { ...target, accountId: "other" }]) assert.equal(parseConflictTarget(invalid), null);
  assert.deepEqual(revealConflict(target, snapshot, [], [claim], details), { key: snapshot.rows[0].key, ...emails });
  assert.equal(revealConflict(target, snapshot, [], [claim, claim], details), null);
  assert.equal(revealConflict(target, snapshot, [], [], details), null);
  assert.equal(revealConflict(target, snapshot, [], [claim], new Map()), null);
  const teams = projectOpenAgents({ ...input(), batches: [batch("alpha", [agent("one", { agent: "claude-agent-teams" })])],
    rosters: [blocked], sessionProfiles: [claim] });
  assert.deepEqual(revealConflict(target, teams, [], [claim], details), { key: teams.rows[0].key, ...emails });
});

test("a native Claude conflict needs an exact saved profile, regardless of the globally selected account", () => {
  const shared = { createdAt: 1, updatedAt: 2, lastAuthenticatedAt: 2, authMethod: "subscription-oauth" };
  const conflict = { ...shared, id: "account-example", email: "saved@example.org", needsSignIn: true,
    home: "/synthetic/claude-profiles/account-example/home",
    mismatchedLogin: { email: "other@example.org", organizationName: null, organizationUuid: null } };
  const healthy = { ...shared, id: "healthy", email: "valid@example.org" };
  const receipt = native().account;
  for (const activeAccountId of [healthy.id, conflict.id, null]) {
    const accounts = roster("claude", { accounts: [conflict, healthy], activeAccountId });
    const render = (changes = {}, provider = "claude") => projectOpenAgents({
      ...input(), rosters: [accounts], nativeRows: [native({ provider, account: { ...receipt, ...changes } })]
    }).rows.at(-1);
    for (const evidence of ["acquired-receipt", "launch-record"]) {
      for (const owner of ["live", "saved"]) {
        const row = render({ evidence, owner });
        assert.deepEqual(row.account, { state: "profile-conflict", email: null, evidence: null });
        assert.equal(row.details.accountId, null);
        assert.doesNotMatch(JSON.stringify(row), /account-example|synthetic|@example/);
        assert.equal(compareAgentObservation(policy([{ email: conflict.email }]), {
          projectId: "project-example", account: row.account, provider: row.provider, accountId: row.details.accountId
        }).outcome, "unknown");
      }
    }
    for (const change of [{ evidence: "none" }, { owner: "unknown" }, { accountId: "missing" }, { kind: "system", accountId: null }]) {
      assert.equal(render(change).account.state, "unavailable");
    }
    assert.equal(render({}, "codex").account.state, "unavailable");
    assert.deepEqual(render({ accountId: "healthy" }).account, observed(healthy.email, "last-launch"));
  }
});

test("policy red marks describe only well-identified observations and distinguish current system metadata", () => {
  const check = (accounts, account = observed("wrong@example.org"), accountId = "wrong-account", provider = "claude") => compareAgentObservation(policy(accounts), { projectId: "project-example", provider, account, accountId });
  assert.equal(check([{ email: "engineer@example.org" }]).outcome, "violation");
  assert.equal(check([{ accountId: "account-example" }]).outcome, "violation");
  assert.deepEqual(check([{ accountId: "account-example" }], observed("wrong@example.org"), null), { outcome: "unknown", reason: "account-id-unavailable" });
  assert.equal(check([{ email: "engineer@example.org" }], observed("engineer@example.org"), null).outcome, "observed-match");
  assert.deepEqual(check([{ email: "engineer@example.org" }], observed("wrong@example.org", "system-profile-now"), null), { outcome: "unknown", reason: "system-profile-now-mismatch" });
  const absent = { state: "unavailable", email: null, evidence: null };
  assert.equal(check([], absent, null).outcome, "violation");
  assert.equal(check("any", absent, null).outcome, "unrestricted");
  assert.equal(check([{ email: "engineer@example.org" }], absent, null).outcome, "unknown");
  assert.equal(check("any", absent, null, "codex").reason, "provider-denied");
  assert.equal(check("any", absent, null, "claude-agent-teams").reason, "provider-denied");
  assert.equal(check("any", absent, null, "unsupported-provider").reason, "provider-unknown");
  assert.equal(check([{ accountId: "wrong-account" }], observed("wrong@example.org", "system-profile-now"), "wrong-account").reason, "input-invalid");
  assert.equal(check([{ email: "engineer@example.org" }], { ...observed("wrong@example.org"), extra: "canary" }).reason, "input-invalid");
});

test("agent branding keeps exact provider IDs and does not infer accounts from their logos", () => {
  const fixture = input()
  const providers = ["antigravity", "gemini", "cursor", "cursor-agent", "opencode2", "copilot", "qoder-cn", "dsb", "untrusted/../claude"]
  fixture.batches = [batch("alpha", providers.map((kind, i) => agent("sample-" + i, { agent: kind })))]
  const rows = projectOpenAgents(fixture).rows
  assert.deepEqual(rows.map(row => row.provider).sort(), [...providers.slice(0, -1), "unknown"].sort())
  assert.ok(rows.every(row => row.account.state === "unsupported" && row.account.email === null))
  assert.equal(rows.find(row => row.provider === "antigravity")?.providerLabel, "Antigravity")
})
