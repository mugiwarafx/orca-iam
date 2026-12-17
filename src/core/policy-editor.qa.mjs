import assert from "node:assert/strict";
import test from "node:test";
import { parsePolicy } from "./policy.ts";
import { projectProvidersJson, parseProjectProvidersJson, upsertProjectPolicy } from "./policy-editor.ts";

test("project editor preserves mode and every unrelated rule while changing only the exact project", () => {
  const original = parsePolicy({ version: 1, mode: "enforce", projects: [{ projectId: "one", providers: [{ provider: "codex", accounts: "any" }] }, { projectId: "other", providers: [] }] });
  const edited = upsertProjectPolicy(original, "one", parseProjectProvidersJson('[{"provider":"claude","accounts":[{"email":"Engineer@EXAMPLE.ORG"}]}]'));
  assert.equal(edited.mode, "enforce");
  assert.deepEqual(edited.projects[1], original.projects[1]);
  assert.equal(original.projects[0].providers[0].provider, "codex");
  assert.equal(edited.projects[0].providers[0].accounts[0].email, "engineer@example.org");
  assert.equal(projectProvidersJson(original, "absent").configured, false);
  assert.equal(projectProvidersJson(original, "other").configured, true);
  assert.deepEqual(upsertProjectPolicy(original, "new", []).projects.at(-1), { projectId: "new", providers: [] });
});

test("editor validation rejects duplicate raw keys, malformed rules, injection and oversized settings with a static error", () => {
  for (const text of ['{}', '[{"provider":"claude","accounts":[],"accounts":"any"}]', '[{"provider":"claude","accounts":"any"},{"provider":"claude","accounts":[]}]', '[],"projectId":"injected"', '[]},{"projectId":"second","providers":[]', ' '.repeat(10001), '[{"provider":"claude","accounts":[{"email":"private-canary@example.org","extra":true}]}]']) {
    assert.throws(() => parseProjectProvidersJson(text), { message: "Invalid project policy" });
  }
  const empty = parsePolicy({ version: 1, mode: "audit", projects: [] });
  assert.throws(() => upsertProjectPolicy(empty, " bad", []), { message: "Invalid project policy" });
  const many = Array.from({ length: 80 }, (_, index) => ({ provider: `provider-${index}`, accounts: [{ accountId: "a".repeat(200) }] }));
  assert.throws(() => upsertProjectPolicy(empty, "one", many), { message: "Invalid project policy" });
});

test("a compact valid policy remains editable when pretty formatting would exceed the text limit", () => {
  const providers = Array.from({ length: 42 }, (_, index) => ({ provider: `provider-${index}`, accounts: [{ accountId: "a".repeat(150) }] }));
  const policy = parsePolicy({ version: 1, mode: "audit", projects: [{ projectId: "x", providers }] });
  assert(JSON.stringify(policy).length < 10000);
  assert(JSON.stringify(providers, null, 2).length > 10000);
  const draft = projectProvidersJson(policy, "x");
  assert(draft.providersJson.length <= 10000);
  assert.equal(parseProjectProvidersJson(draft.providersJson).length, 42);
});
