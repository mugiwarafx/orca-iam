import { readFile } from 'node:fs/promises';
import Ajv2020 from 'ajv/dist/2020.js';
import { parsePolicyJson } from '../src/core/policy.ts';

const filename = process.argv[2];
if (!filename || process.argv.length !== 3) {
  console.error('Usage: npm run policy:check -- <policy.json>');
  process.exit(1);
}

try {
  const schema = JSON.parse(await readFile(new URL('../schema/policy.schema.json', import.meta.url), 'utf8'));
  const validate = new Ajv2020({ strict: true }).compile(schema);
  const text = await readFile(filename, 'utf8');
  const raw = JSON.parse(text);
  if (!validate(raw)) throw new Error();
  const policy = parsePolicyJson(text);
  console.log(JSON.stringify({ valid: true, mode: policy.mode, projects: policy.projects.length }));
} catch {
  console.error('Invalid or unreadable policy. See docs/policy.md for the accepted format.');
  process.exitCode = 1;
}
