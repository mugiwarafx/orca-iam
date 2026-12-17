# Contributing to Orca IAM

A useful bug report can be as small as a fictional policy, a launch type and the label you saw. For a suspected policy bypass or data leak, follow [SECURITY.md](SECURITY.md) before opening a public issue or pull request.

## Pick a starting point

| To change | Start with | Check |
| --- | --- | --- |
| Provider rules or account selectors | [Policy contract](docs/policy.md), `src/core/policy.ts`, `schema/` | Keep the parser, schema and examples in sync. Cover both modes and unknown identity. |
| Account detection | [Identity sources](docs/identity-resolution.md), `src/host/`, `src/core/agents.ts` | Use synthetic metadata. Exercise missing, stale and ambiguous matches. |
| Panel or policy editor | `src/panel.tsx`, `src/policy-editor.tsx`, `src/panel.fixtures.ts` | Check light and dark themes, narrow panels and workspace changes. |
| Launch hook or worker | `src/worker.ts`, [host integration](docs/integration.md) | Cover invalid settings, unresolved scope and failed host calls. |

For a new permission, data source or change to launch behavior, describe the use case in an [issue](https://github.com/mugiwarafx/orca-iam/issues/new/choose) first so we can discuss the tradeoffs.

## Run a local check

Fork the repository, clone your fork and create a branch from `main`. Use Node.js 24 and a macOS shell with `/usr/bin/sqlite3`. The Node tests use temporary databases and stand-in commands. You can run them without signing in to any provider or installing IAM.

```sh
npm ci --ignore-scripts
npm test
npm run policy:check -- examples/audit.json
npm run build
```

These are the [Node checks](.github/workflows/checks.yml) on pushes to `main` and pull requests. For a focused run, use a command such as `node --test src/core/policy.qa.mjs`.

For the full suite, install the Orca CLI (tested on 1.4.312) and run `npm run check`. This adds generated types, strict TypeScript checks, Orca tests, manifest validation and panel render checks. Orca runs checkout code with your user permissions. Review unfamiliar changes before running it. See [development commands](README.md#development) for individual steps.

## Keep account data private

- Use invented project IDs, titles and addresses such as `reviewer@example.org`. Keep real policies, session databases, logs and screenshots out of issues, commits and test fixtures.
- Preserve the distinction between an observed profile and the login a new launch will use. An observation alone cannot authorize a restricted launch.
- If a change introduces a runtime file, add it to `scripts/build.mjs` and the expected file list in `tests/build.qa.mjs`. Leave generated files under `.orca/`, `dist/` and `node_modules/` out of commits.

## Submit a pull request

Explain what changes for users and how you tested it. Include a regression test for a bug when possible. If a check requires an Orca installation you do not have, say which check you skipped. Update the relevant guide when behavior changes.

Keep feedback focused on the work. See the [code of conduct](CODE_OF_CONDUCT.md).
