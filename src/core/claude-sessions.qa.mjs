import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, realpath, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createClaudeSessionProfileReader, CLAUDE_SESSION_FILE_MAX_BYTES, CLAUDE_SESSION_FILE_LIMIT } from "../host/claude-sessions.ts";

async function fixture() {
  const temporary = await mkdtemp(join(tmpdir(), "iam-session-profile-"));
  const root = await realpath(temporary);
  const workspacePath = join(root, "project");
  const home = join(root, "claude-profiles", "account-example", "home");
  const sessions = join(home, "sessions");
  const homeDirectory = join(root, "user-home");
  await Promise.all([mkdir(workspacePath, { recursive: true }), mkdir(sessions, { recursive: true }), mkdir(homeDirectory)]);
  const roster = { provider: "claude", state: "ready", byAccountId: { "account-example": "engineer@example.org" }, managedHomes: [{ accountId: "account-example", home }], systemEmail: null, systemHome: null, reason: "roster-ready" };
  const target = { workspaceId: "workspace-example", workspacePath, terminalId: "terminal-example", sessionId: "session-example" };
  const reader = createClaudeSessionProfileReader({ homeDirectory, profileDirectory: root, processAlive: (pid) => pid === 123 || pid === 124 });
  const save = (value, filename = "123.json") => writeFile(join(sessions, filename), typeof value === "string" ? value : JSON.stringify(value));
  const record = (extra = {}) => ({ pid: 123, sessionId: target.sessionId, cwd: workspacePath, ...extra });
  return { root, workspacePath, sessions, home, homeDirectory, roster, target, reader, save, record, close: () => rm(root, { recursive: true, force: true }) };
}

test("live Claude metadata resolves one profile for exact or canonical descendant cwd without reading credentials", async () => {
  const f = await fixture();
  try {
    await f.save(f.record({ startedAt: 1, procStart: "1", version: "example", peerProtocol: 1, peerFeatures: [], kind: "cli", entrypoint: "cli", pidDomain: "local", asksForConvertedSkills: false, messagingSocketPath: "/synthetic/socket-not-opened", name: "example", nameSource: "user", nameSince: 1, updatedAt: 1, status: "working", statusUpdatedAt: 1 }));
    const exact = await f.reader({ targets: [f.target], roster: f.roster });
    assert.equal(exact.state, "ok");
    assert.equal(exact.matches.length, 1);
    assert.deepEqual(exact.matches[0], { workspaceId: f.target.workspaceId, terminalId: f.target.terminalId, sessionId: f.target.sessionId, provider: "claude", email: "engineer@example.org", accountId: "account-example", source: "session-profile" });
    assert(!JSON.stringify(exact).includes(f.root));
    const descendant = join(f.workspacePath, "nested"); await mkdir(descendant);
    await f.save(f.record({ cwd: descendant }));
    assert.equal((await f.reader({ targets: [f.target], roster: f.roster })).matches.length, 1);
  } finally { await f.close(); }
});

test("the reader accepts Claude Code 2.1.357 metadata without exposing the prompt timestamp or skill flag", async () => {
  const f = await fixture();
  try {
    for (const extra of [
      { promptedAt: 0 },
      { asksForConvertedSkills: null },
      { status: "waiting", waitingFor: "synthetic private text" },
      { promptedAt: 456, asksForConvertedSkills: null, waitingFor: "synthetic private text" },
      { promptedAt: 789, asksForConvertedSkills: true }
    ]) {
      await f.save(f.record({ version: "2.1.357", ...extra }));
      const result = await f.reader({ targets: [f.target], roster: f.roster });
      assert.equal(result.state, "ok");
      assert.equal(result.partial, false);
      assert.equal(result.matches.length, 1);
      assert.equal(result.matches[0].accountId, "account-example");
      assert.equal(result.matches[0].source, "session-profile");
      assert.doesNotMatch(JSON.stringify(result), /promptedAt|asksForConvertedSkills|waitingFor|synthetic private text/);
    }
  } finally { await f.close(); }
});

test("malformed prompt times, wait states or skill flags prevent attribution even in a different session", async () => {
  const f = await fixture();
  try {
    await f.save(f.record());
    for (const extra of [
      { promptedAt: -1 }, { promptedAt: "123" }, { promptedAt: null }, { promptedAt: {} },
      { waitingFor: false }, { waitingFor: "a".repeat(4097) }, { waitingFor: "invalid\0value" },
      { asksForConvertedSkills: 0 }, { asksForConvertedSkills: "false" }, { asksForConvertedSkills: [] }
    ]) {
      await f.save(f.record({ pid: 124, sessionId: "another-session", ...extra }), "124.json");
      const result = await f.reader({ targets: [f.target], roster: f.roster });
      assert.equal(result.state, "ok");
      assert.equal(result.partial, true);
      assert.equal(result.matches.length, 0);
    }
    const overflow = JSON.stringify(f.record({ pid: 124, sessionId: "another-session", promptedAt: 1 }))
      .replace('"promptedAt":1', '"promptedAt":1e999');
    await f.save(overflow, "124.json");
    assert.deepEqual(await f.reader({ targets: [f.target], roster: f.roster }), { state: "ok", matches: [], partial: true });
  } finally { await f.close(); }
});

test("a conflicting home yields a warning for its own live session and counts toward duplicate checks", async () => {
  const f = await fixture();
  try {
    const home = join(f.root, "claude-profiles", "conflicting", "home");
    const sessions = join(home, "sessions");
    await mkdir(sessions, { recursive: true });
    const roster = { ...f.roster, managedHomes: [...f.roster.managedHomes, { accountId: "conflicting", home, loginMismatch: true }] };
    const other = { ...f.target, terminalId: "another-terminal", sessionId: "second-session" };
    const targets = [f.target, other];
    await f.save(f.record({ promptedAt: 1, asksForConvertedSkills: null }));
    const write = (sessionId) => writeFile(join(sessions, "124.json"), JSON.stringify(f.record({ pid: 124, sessionId, waitingFor: "input" })));
    await write(other.sessionId);
    const result = await f.reader({ roster, targets });
    assert.equal(result.partial, false);
    assert.equal(result.matches.length, 2);
    assert.equal(result.matches[0].email, "engineer@example.org");
    assert.deepEqual(result.matches[1], { workspaceId: other.workspaceId, terminalId: other.terminalId,
      sessionId: other.sessionId, provider: "claude", accountId: "conflicting", email: null, source: "profile-conflict" });
    await write(f.target.sessionId);
    assert.deepEqual((await f.reader({ roster, targets })).matches, []);
    const inconsistent = { ...roster, byAccountId: { ...roster.byAccountId, conflicting: "bad@example.org" } };
    assert.equal((await f.reader({ roster: inconsistent, targets })).reason, "invalid-input");
  } finally { await f.close(); }
});

test("unrelated cwd is not probed, duplicate target sessions are unknown and profile suffix alone grants no access", async () => {
  const f = await fixture();
  try {
    await f.save(f.record({ sessionId: "unrelated-session", cwd: join(f.root, "does-not-exist") }));
    const unrelated = await f.reader({ targets: [f.target], roster: f.roster });
    assert.equal(unrelated.partial, false);
    await f.save(f.record());
    const duplicate = await f.reader({ targets: [f.target, { ...f.target, terminalId: "another-terminal" }], roster: f.roster });
    assert.equal(duplicate.matches.length, 0); assert.equal(duplicate.partial, true);
    const wrong = createClaudeSessionProfileReader({ homeDirectory: f.homeDirectory, profileDirectory: f.homeDirectory, processAlive: () => true });
    assert.deepEqual(await wrong({ targets: [f.target], roster: f.roster }), { state: "unavailable", reason: "invalid-input" });
  } finally { await f.close(); }
});

test("session matching refuses prefix siblings, wrong sessions, dead PIDs and PID filename mismatches", async () => {
  const f = await fixture();
  try {
    const sibling = `${f.workspacePath}-other`; await mkdir(sibling);
    for (const record of [f.record({ cwd: sibling }), f.record({ sessionId: "other-session" })]) {
      await f.save(record);
      assert.equal((await f.reader({ targets: [f.target], roster: f.roster })).matches.length, 0);
    }
    await f.save(f.record({ pid: 999 }), "999.json"); await rm(join(f.sessions, "123.json"));
    assert.equal((await f.reader({ targets: [f.target], roster: f.roster })).matches.length, 0);
    await rm(join(f.sessions, "999.json")); await f.save(f.record({ pid: 124 }));
    const mismatch = await f.reader({ targets: [f.target], roster: f.roster });
    assert.equal(mismatch.matches.length, 0); assert.equal(mismatch.partial, true);
  } finally { await f.close(); }
});

test("ambiguous process metadata never picks a profile and unsafe files never yield matches", async () => {
  const f = await fixture();
  try {
    await f.save(f.record()); await f.save(f.record({ pid: 124 }), "124.json");
    assert.equal((await f.reader({ targets: [f.target], roster: f.roster })).matches.length, 0);
    await rm(join(f.sessions, "124.json"));
    const raw = JSON.stringify(f.record()).replace('"sessionId":', '"sessionId":"discarded","sessionId":');
    await f.save(raw);
    assert.equal((await f.reader({ targets: [f.target], roster: f.roster })).partial, true);
    await f.save(" ".repeat(CLAUDE_SESSION_FILE_MAX_BYTES + 1));
    assert.equal((await f.reader({ targets: [f.target], roster: f.roster })).matches.length, 0);
    await f.save(f.record({ unexpected: "synthetic-private-canary" }));
    assert.equal((await f.reader({ targets: [f.target], roster: f.roster })).partial, true);
  } finally { await f.close(); }
});

test("symlink files, directories and cwd escapes are rejected", async () => {
  const f = await fixture();
  try {
    const outside = join(f.root, "outside"); await mkdir(outside);
    const destination = join(outside, "123.json"); await writeFile(destination, JSON.stringify(f.record()));
    await symlink(destination, join(f.sessions, "123.json"));
    assert.equal((await f.reader({ targets: [f.target], roster: f.roster })).partial, true);
    await rm(join(f.sessions, "123.json"));
    const link = join(f.workspacePath, "escape"); await symlink(outside, link);
    await f.save(f.record({ cwd: link }));
    assert.equal((await f.reader({ targets: [f.target], roster: f.roster })).matches.length, 0);
    await rm(f.sessions, { recursive: true }); await symlink(outside, f.sessions);
    assert.equal((await f.reader({ targets: [f.target], roster: f.roster })).partial, true);
  } finally { await f.close(); }
});

test("the exact system home resolves only its independent safe roster email", async () => {
  const f = await fixture();
  try {
    const home = join(f.homeDirectory, ".claude"); await mkdir(join(home, "sessions"), { recursive: true });
    await writeFile(join(home, "sessions", "123.json"), JSON.stringify(f.record()));
    const roster = { ...f.roster, managedHomes: [], systemHome: home, systemEmail: "system@example.org" };
    const value = await f.reader({ targets: [f.target], roster });
    assert.equal(value.matches[0].accountId, null); assert.equal(value.matches[0].email, "system@example.org");
    assert.equal((await f.reader({ targets: [f.target], roster: { ...roster, systemHome: f.home } })).matches.length, 0);
    const controller = new AbortController(); controller.abort();
    assert.deepEqual(await f.reader({ targets: [f.target], roster, signal: controller.signal }), { state: "unavailable", reason: "aborted" });
  } finally { await f.close(); }
});

test("file count is bounded and an unscanned tail never yields a supposedly unique match", async () => {
  const f = await fixture();
  try {
    await Promise.all(Array.from({ length: CLAUDE_SESSION_FILE_LIMIT + 1 }, (_, index) => {
      const pid = 1000 + index;
      return f.save(f.record({ pid }), `${pid}.json`);
    }));
    const result = await f.reader({ targets: [f.target], roster: f.roster });
    assert.equal(result.matches.length, 0); assert.equal(result.partial, true);
  } finally { await f.close(); }
});
