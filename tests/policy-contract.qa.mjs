import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import Ajv2020 from 'ajv/dist/2020.js';
import { evaluate, parsePolicy, parsePolicyJson, POLICY_JSON_MAX_LENGTH } from '../src/core/policy.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const schema = JSON.parse(readFileSync(new URL('../schema/policy.schema.json', import.meta.url), 'utf8'));
const validate = new Ajv2020({ strict: true, allErrors: true }).compile(schema);
const sample = () => ({
  version: 1,
  mode: 'enforce',
  projects: [{
    projectId: '11111111-1111-4111-8111-111111111111',
    providers: [{ provider: 'claude', accounts: [{ email: 'engineer@example.org' }] }],
  }],
});
const accepted = (value) => {
  try { parsePolicy(value); return true; } catch { return false; }
};
const changed = (mutate) => {
  const value = sample();
  mutate(value);
  return value;
};

test('JSON Schema and parser agree on the documented structural contract', async (t) => {
  const fixtures = [
    ['minimal audit', { version: 1, mode: 'audit', projects: [] }, true],
    ['minimal enforce', { version: 1, mode: 'enforce', projects: [] }, true],
    ['restricted email', sample(), true],
    ['opaque IDs and provider', changed((p) => {
      p.projects[0].projectId = 'project:literal/*';
      p.projects[0].providers[0] = { provider: 'future.provider-v2', accounts: [{ accountId: 'Case-Sensitive:123' }] };
    }), true],
    ['provider any', changed((p) => { p.projects[0].providers[0].accounts = 'any'; }), true],
    ['empty provider list', changed((p) => { p.projects[0].providers = []; }), true],
    ['empty account list', changed((p) => { p.projects[0].providers[0].accounts = []; }), true],
    ['different selector kinds', changed((p) => {
      p.projects[0].providers[0].accounts = [{ accountId: 'person@example.org' }, { email: 'person@example.org' }];
    }), true],
    ['null root', null, false],
    ['array root', [], false],
    ['missing version', changed((p) => { delete p.version; }), false],
    ['wrong version', changed((p) => { p.version = 2; }), false],
    ['text version', changed((p) => { p.version = '1'; }), false],
    ['unknown mode', changed((p) => { p.mode = 'warn'; }), false],
    ['missing projects', changed((p) => { delete p.projects; }), false],
    ['null projects', changed((p) => { p.projects = null; }), false],
    ['root extra', changed((p) => { p.identity = { email: 'person@example.org' }; }), false],
    ['project extra', changed((p) => { p.projects[0].name = 'display-name'; }), false],
    ['missing providers', changed((p) => { delete p.projects[0].providers; }), false],
    ['null providers', changed((p) => { p.projects[0].providers = null; }), false],
    ['provider extra', changed((p) => { p.projects[0].providers[0].mode = 'audit'; }), false],
    ['missing accounts', changed((p) => { delete p.projects[0].providers[0].accounts; }), false],
    ['wrong wildcard', changed((p) => { p.projects[0].providers[0].accounts = '*'; }), false],
    ['null accounts', changed((p) => { p.projects[0].providers[0].accounts = null; }), false],
    ['bare selector string', changed((p) => { p.projects[0].providers[0].accounts = ['engineer@example.org']; }), false],
    ['empty selector', changed((p) => { p.projects[0].providers[0].accounts = [{}]; }), false],
    ['both selector fields', changed((p) => {
      p.projects[0].providers[0].accounts = [{ accountId: 'primary', email: 'engineer@example.org' }];
    }), false],
    ['selector extra', changed((p) => { p.projects[0].providers[0].accounts[0].label = 'display-name'; }), false],
    ['exact duplicate project', changed((p) => { p.projects.push(structuredClone(p.projects[0])); }), false],
    ['exact duplicate provider', changed((p) => { p.projects[0].providers.push(structuredClone(p.projects[0].providers[0])); }), false],
    ['exact duplicate selector', changed((p) => { p.projects[0].providers[0].accounts.push({ email: 'engineer@example.org' }); }), false],
  ];

  for (const [field, set] of [
    ['project ID', (p, value) => { p.projects[0].projectId = value; }],
    ['provider', (p, value) => { p.projects[0].providers[0].provider = value; }],
    ['account ID', (p, value) => { p.projects[0].providers[0].accounts = [{ accountId: value }]; }],
  ]) {
    for (const [label, value, expected] of [
      ['one character', 'A', true],
      ['maximum length', 'a'.repeat(256), true],
      ['over maximum', 'a'.repeat(257), false],
      ['empty', '', false],
      ['leading space', ' a', false],
      ['trailing space', 'a ', false],
      ['final newline', 'a\n', false],
      ['embedded tab', 'a\tb', false],
      ['NUL', 'a\0b', false],
      ['DEL', 'a\u007fb', false],
      ['non-ASCII', 'café', false],
      ['number', 123, false],
      ['null', null, false],
    ]) fixtures.push([`${field}: ${label}`, changed((p) => set(p, value)), expected]);
  }
  for (const [label, value, expected] of [
    ['mixed case', 'Engineer@Example.ORG', true],
    ['tag and dots', 'engineering.build+ci@example.org', true],
    ['local maximum', `${'a'.repeat(64)}@example.org`, true],
    ['domain label maximum', `a@${'b'.repeat(63)}.org`, true],
    ['address maximum', `${'a'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(61)}`, true],
    ['address over maximum', `${'a'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(62)}`, false],
    ['local too long', `${'a'.repeat(65)}@example.org`, false],
    ['label too long', `a@${'b'.repeat(64)}.org`, false],
    ['leading dot', '.a@example.org', false],
    ['consecutive dots', 'a..b@example.org', false],
    ['trailing local dot', 'a.@example.org', false],
    ['leading domain hyphen', 'a@-example.org', false],
    ['single domain label', 'a@localhost', false],
    ['quoted local part', '"a b"@example.org', false],
    ['Unicode local part', 'café@example.org', false],
    ['IP literal', 'a@[127.0.0.1]', false],
    ['final newline', 'a@example.org\n', false],
    ['trailing space', 'a@example.org ', false],
    ['number', 123, false],
    ['null', null, false],
  ]) fixtures.push([`email: ${label}`, changed((p) => {
    p.projects[0].providers[0].accounts = [{ email: value }];
  }), expected]);

  for (const [label, value, expected] of fixtures) {
    await t.test(label, () => {
      assert.equal(validate(value), expected, 'JSON Schema acceptance');
      assert.equal(accepted(value), expected, 'runtime parser acceptance');
    });
  }
});

test('semantic uniqueness is a documented parser step after schema validation', () => {
  const fixtures = [
    changed((p) => { p.projects.push({ projectId: p.projects[0].projectId, providers: [] }); }),
    changed((p) => { p.projects[0].providers.push({ provider: 'claude', accounts: 'any' }); }),
    changed((p) => { p.projects[0].providers[0].accounts.push({ email: 'ENGINEER@EXAMPLE.ORG' }); }),
  ];
  for (const fixture of fixtures) {
    assert.equal(validate(fixture), true, 'schema permits structurally different entries');
    assert.equal(accepted(fixture), false, 'parser rejects repeated policy keys');
  }
});

test('raw JSON entry rejects repeated decoded members that post-parse schema validation cannot see', () => {
  const duplicateTexts = [
    '{"version":1,"mode":"enforce","mode":"audit","projects":[]}',
    String.raw`{"version":1,"\u0076ersion":1,"mode":"audit","projects":[]}`,
    '{"version":1,"mode":"audit","projects":[{"projectId":"a","projectId":"b","providers":[]}]}',
    '{"version":1,"mode":"audit","projects":[{"projectId":"a","providers":[{"provider":"claude","accounts":[],"accounts":"any"}]}]}',
    String.raw`{"version":1,"mode":"audit","projects":[{"projectId":"a","providers":[{"provider":"claude","accounts":[{"email":"other@example.org","\u0065mail":"engineer@example.org"}]}]}]}`,
  ];
  for (const text of duplicateTexts) {
    assert.equal(validate(JSON.parse(text)), true, 'decoded schema cannot detect raw duplicate names');
    assert.throws(() => parsePolicyJson(text), { message: 'Invalid IAM policy' });
  }
  const punctuation = sample();
  punctuation.projects[0].projectId = 'opaque:"quoted":\\value';
  const parsed = parsePolicyJson(JSON.stringify(punctuation));
  assert.equal(parsed.projects[0].projectId, punctuation.projects[0].projectId);
});

test('raw policy bound is consistent with the manifest and counts UTF-16 code units', () => {
  const manifest = JSON.parse(readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8'));
  const setting = manifest.contributes.settings.find((item) => item.key === 'policy');
  assert.equal(POLICY_JSON_MAX_LENGTH, 10000);
  assert.equal(setting.maxLength, POLICY_JSON_MAX_LENGTH);
  const text = JSON.stringify({ version: 1, mode: 'audit', projects: [] });
  assert.equal(parsePolicyJson(text.padEnd(POLICY_JSON_MAX_LENGTH, ' ')).mode, 'audit');
  assert.throws(() => parsePolicyJson(text.padEnd(POLICY_JSON_MAX_LENGTH + 1, ' ')), { message: 'Invalid IAM policy' });
});

test('every shipped example validates and refuses restricted accounts without launch proof', () => {
  const directory = new URL('../examples/', import.meta.url);
  const files = readdirSync(directory).filter((name) => name.endsWith('.json'));
  assert(files.length >= 3);
  for (const filename of files) {
    const raw = JSON.parse(readFileSync(new URL(filename, directory), 'utf8'));
    assert.equal(validate(raw), true, 'example matches JSON Schema');
    const policy = parsePolicy(raw);
    for (const project of policy.projects) {
      for (const rule of project.providers) {
        const decision = evaluate(policy, { projectId: project.projectId, provider: rule.provider });
        if (rule.accounts === 'any') {
          assert.equal(decision.effect, 'allow');
        } else {
          assert.equal(decision.effect, policy.mode === 'audit' ? 'would-deny' : 'deny');
          assert.equal(decision.reason, rule.accounts.length ? 'identity-unverified' : 'accounts-denied');
        }
      }
      const missingProvider = evaluate(policy, { projectId: project.projectId, provider: '__qa_absent_provider__' });
      assert.equal(missingProvider.reason, 'provider-denied');
      assert.equal(missingProvider.effect, policy.mode === 'audit' ? 'would-deny' : 'deny');
    }
    const unknownProject = evaluate(policy, { projectId: null, provider: 'claude' });
    assert.equal(unknownProject.effect, policy.projects.length ? (policy.mode === 'audit' ? 'would-deny' : 'deny') : 'allow');
  }
});

test('invalid and untrusted inputs do not leak synthetic identities or properties', () => {
  const marker = 'IAM_SYNTHETIC_CANARY_91b8f7';
  const email = `${marker}@example.invalid`;
  const canaries = [marker, email, `/synthetic-private/${marker}`, `token-${marker}`];
  const invalidPolicies = [
    changed((p) => { p[marker] = canaries; }),
    changed((p) => { p.projects[0].providers[0].accounts = [{ email: `${email}\n` }]; }),
    changed((p) => { p.projects[0].providers[0].accounts = [{ accountId: marker, extra: canaries[3] }]; }),
    Object.defineProperty(sample(), 'projects', { get() { throw new Error(marker); } }),
    new Proxy({}, { ownKeys() { throw new Error(marker); } }),
  ];
  const outputs = [];
  const original = new Map(['log', 'info', 'warn', 'error', 'debug'].map((key) => [key, console[key]]));
  try {
    for (const key of original.keys()) console[key] = (...values) => outputs.push(values.join(' '));
    for (const value of invalidPolicies) {
      let error;
      try { parsePolicy(value); } catch (caught) { error = caught; }
      assert(error instanceof Error);
      assert.equal(error.message, 'Invalid IAM policy');
      outputs.push(error.message);
    }
    const policy = parsePolicy(sample());
    for (const identity of [{ accountId: marker }, { email }, { email: `${email}\n` }, { [marker]: canaries }]) {
      const decision = evaluate(policy, { projectId: policy.projects[0].projectId, provider: 'claude', identity });
      assert.equal(decision.effect, 'deny');
      assert.deepEqual(Object.keys(decision).sort(), ['effect', 'reason']);
      outputs.push(JSON.stringify(decision));
    }
  } finally {
    for (const [key, value] of original) console[key] = value;
  }
  assert(outputs.length > 0);
  for (const canary of canaries) assert(!outputs.some((output) => output.includes(canary)), 'sanitized output');
});

test('developer policy checker validates examples and sanitizes malformed file diagnostics', () => {
  const good = spawnSync(process.execPath, ['scripts/check-policy.mjs', 'examples/enforce.json'], { cwd: root, encoding: 'utf8' });
  assert.equal(good.status, 0);
  assert.deepEqual(JSON.parse(good.stdout), { valid: true, mode: 'enforce', projects: 2 });
  const directory = mkdtempSync(new URL('./.policy-canary-', import.meta.url));
  const marker = 'IAM_SYNTHETIC_FILE_CANARY_64a7b2';
  try {
    const filename = `${directory}/policy.json`;
    for (const text of [
      JSON.stringify({ ...sample(), [marker]: `${marker}@example.invalid` }),
      `{"version":1,"mode":"${marker}","mode":"audit","projects":[]}`,
      JSON.stringify({ version: 1, mode: 'audit', projects: [] }).padEnd(POLICY_JSON_MAX_LENGTH + 1, ' '),
    ]) {
      writeFileSync(filename, text);
      const bad = spawnSync(process.execPath, ['scripts/check-policy.mjs', filename], { cwd: root, encoding: 'utf8' });
      assert.equal(bad.status, 1);
      assert(!(bad.stdout + bad.stderr).includes(marker), 'checker diagnostics are sanitized');
      assert.equal(bad.stdout, '');
      assert.match(bad.stderr, /^Invalid or unreadable policy\./);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
