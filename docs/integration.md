# Orca integration and verification

The baseline is Orca **1.4.312**, plugin API major 1. Host behavior below was checked against the tagged [host API reference](https://github.com/stablyai/orca/blob/v1.4.312/docs/reference/plugin-host-api.md) and source, plus local stand-in tests. The development commands perform no plugin installation or loading. No real provider session, account or credential is needed by the checks.

## Launch scope

`agent.launch.before` exposes an agent ID, workspace ID/kind, optional terminal ID, command and plugin-added environment. It exposes no proven final account identity. The tagged [terminal spawn integration](https://github.com/stablyai/orca/blob/v1.4.312/src/main/ipc/pty/spawn/spawn-agent-launch-plugin-hook.ts) skips restores and resumes and sends the raw worktree ID for eligible launches. It supplies an empty hook environment before later host launch preparation.

| Surface or condition | This milestone |
| --- | --- |
| New Orca-managed agent CLI launch that reaches the hook | Resolve project and evaluate the exact hook agent ID. |
| Native chat, including native workers and automations | Outside launch enforcement. Saved open local tabs can appear in the advisory inventory. |
| Restored, resumed or already running terminal/session | Outside coverage. |
| Agent typed in a shell, custom shell command or arbitrary wrapper | No reliable coverage or command/account detection. |
| Floating/unknown workspace with configured rules | Unknown project: deny in enforce, would-deny in audit. |
| Listed project/provider with `accounts: "any"` | Provider-only permission. Identity is deliberately unnecessary. |
| Restricted account array | No proof is available: deny/would-deny, or `accounts-denied` for an empty list. |
| Explicit selected-account check | Advisory comparison for the focused, exactly mapped local project. It never changes a launch outcome. |
| Invalid Policy JSON or host lookup rejection | Fixed hard denial in either mode. |
| Hook timeout, throw or worker-start failure | The manifest requests `onError: "deny"`. Effectiveness still depends on Orca dispatching the hook. |
| Plugin disabled, unloaded or hook bypassed by host | No enforcement. |
| SSH, WSL, paired host, mobile, Windows or Linux | No live platform validation. Metadata mapping tests are not a claim of provider/session enforcement there. |

Orca executes trusted workers with the user's machine access. Capabilities constrain host API calls, not Node's filesystem or process access. Declared access is `workspace:read`, `agent:read` and `settings:own`. The editor writes IAM's policy after explicit validation and save. The panel stores the optional `autoDetectAccounts` preference separately. Agent events can schedule an earlier refresh of a visible panel.

The local metadata adapters read scoped native tab metadata. With manual or automatic detection enabled, the visible inventory also requests bounded Claude session metadata and provider account summaries. The adapters do not read credentials or transcripts, use provider auth commands, start agents or change account selections. Orca may perform metadata reads and bookkeeping while answering its provider list command. The policy, observation and inventory cores remain free of I/O. See the [source boundaries](identity-resolution.md).

## Plugin identity and data

Orca derives the publisher from the installation source. This plugin's manifest ID is `iam`. Installing from the GitHub repository gives it the key `mugiwarafx.iam`. A local development folder uses `local.iam`. Avoid enabling both copies together. Check the policy in the copy you use.

General status events report counts and fixed diagnostics. Private panel requests can return project IDs, conversation titles and account observations. The [metadata readers](identity-resolution.md) keep account observations separate from the identity argument used in synthetic policy tests. Orca stores the policy in an ordinary editable plugin setting.

## Exact project mapping

The hook's workspace is always the source of launch scope. The panel reads focus for its own inventory, project ID and editor requests. Those snapshots are not used by the hook. The normal launch lookup requires a complete `workspace.list` result with unique row IDs and one exact matching row ID with a compatible kind and a nonempty `projectId`.

Orca 1.4.312 can emit a `worktree` hook for a registered local folder project while its exact public workspace row is typed `folder`. A narrow exception requires that row's ID to equal the hook ID and the full `projectId::path` key, local host ownership, a bounded project ID, and one corroborating folder entry in a complete `project.list` with the same project ID, path and local host. It does not apply to generic project-group folders, missing project IDs, path prefixes or a different public workspace row. Failed corroboration remains unknown.

Orca's [public workspace ID projection](https://github.com/stablyai/orca/blob/v1.4.312/src/shared/plugins/workers/plugin-host-api-workspace-methods.ts) prefers `identity:<key>` for tracked worktrees, while the hook can send `<repoId>::<worktreePath>`. There is no public arbitrary-workspace resolve method in this API. The source of [`workspace.list` and `project.list`](https://github.com/stablyai/orca/blob/v1.4.312/src/main/plugins/workers/host-api/plugin-host-workspace-list.ts) establishes that `projectId` is the repo ID and project row `id` is that same repo ID.

The narrow legacy fallback accepts only a hook explicitly typed as `worktree` and the CLI-documented `<repoId>::<worktreePath>` shape. It extracts only the opaque repo ID before the first `::`. The suffix must be nonempty and is otherwise ignored. It requires complete lists, exactly one matching Git project, a recognized known host (`local`, `ssh:…` or `runtime:…`), at least one listed workspace for that project, and consistent worktree kind and host ownership across those rows. It does not reconstruct an ID from a path, infer ancestry, read Git metadata, or match names and branches. Missing or ambiguous facts return `null` scope.

This resolves project membership at the catalog level under the trusted host's hook contract. It does not prove a launch's account or inspect the effective command. Project-group folder workspaces without `projectId`, legacy rows without a host that need the fallback and conflicting host copies remain unresolved. If a mapping is unavailable and any rules exist, audit reports `project-unknown`. Enforce refuses. New host APIs should replace this compatibility seam when a direct stable mapping becomes available.

## Checks and evidence

Run `npm ci --ignore-scripts` followed by `npm run check` in a clean local checkout. No plugin load/install command is part of that workflow. Generated `.orca` types, `node_modules` and the runtime artifact `dist/iam` are ignored. Node-only files end in `.qa.mjs`. Orca integration files end in `.test.ts` or `.test.tsx`, so their test counts do not overlap and the runtime payload needs no AJV or TypeScript package.

| Layer | What is exercised | What it does not establish |
| --- | --- | --- |
| AJV draft 2020-12 validation | All examples, malformed shapes, additional properties, string/email bounds, exact duplicate arrays. | Semantic uniqueness by selected keys and repeated raw members. The appropriate parser is still required. |
| Pure core tests | Normalization, immutable snapshots, scope isolation, both modes, empty lists, proof matching and all decision reasons. | A real account behind synthetic proof. |
| Independent schema/runtime checks | Structural parity, explicit schema-valid/parser-invalid semantics, repeated raw member rejection, shared text limit and example no-proof outcomes. | All possible JSON texts or values. |
| Worker stand-in tests | Settings reads, hook decisions, complete and ambiguous catalog mapping, no-proof account refusals and failure behavior. | Real host dispatch or provider authentication. |
| Synthetic CLI subprocesses | Exact provider arguments, filtered env, paths, real stdout parsing, malformed/duplicate output, cancellation, byte/deadline limits and descendant cleanup. | Real account output or provider authentication. |
| Synthetic native SQLite | Read-only unchanged database, scoped tab/title projection, acquired lease fences, boolean token/scope checks, stdin SQL, raw duplicate rejection, home mapping and limits. | Trustworthiness of mutable local metadata or live credentials. |
| Synthetic Claude session metadata | Canonical known roots, exact provider session/workspace association, safe metadata shape and liveness seam. | Actual authentication or immunity to PID reuse. |
| Policy editor stand-ins | Scoped read/validate/save, preserved mode/other projects, exact draft tokens, malformed input and stale settings/focus rejection. | Atomic compare-and-set across external settings writers. |
| Panel/worker selection checks | Explicit private requests, separate policy comparisons, reveal/clear behavior, stale focus/provider/policy handling and no propagation into launch proof. | Live selected-account freshness or a final launch identity. |
| Panel stand-in tests/check | Render and status behavior, explicit ID lookup, safe diagnostics. | A visual desktop session or device testing. |
| Synthetic privacy canaries | Invalid policies, hostile data objects, diagnostic output, developer checker and hook feedback. | OS-level isolation or a protected configuration store. |
| Strict TypeScript / validate / inspect | Generated API types, manifest/source consistency, declared access and package shape. | Security of every host/plugin implementation. |
| Runtime artifact | Reviewed runtime modules, six PNGs, MIT license and provider notice only, repeatable byte-preserving packaging, source/output symlink refusal, validation and stand-in render without development dependencies. | Installation or provider authentication. |
| Brand preview | Original asset hashes, safe local SVG content, headless Chrome hover/focus, themes, reduced motion and narrow viewport. | Every browser or assistive technology. |

Source render checks seed audit, enforce and invalid-setting scenarios. The clean runtime artifact contains no test scenarios. Its unseeded stand-in host omits setting defaults and renders the safe invalid-policy state. That check verifies imports and rendering, while the source scenarios verify the intended initial audit state. The real Settings API applies the manifest's declared default.

Audit is for normal policy refusals, not a promise to continue after corrupt configuration or an unavailable host. The adapter rereads the policy after awaited scope lookup and refuses a further observed setting change during that read. Settings changes clear the last outcome. General status is a local latest-decision snapshot. Private per-agent observations appear only in the requested panel inventory, never in status events or a durable audit trail.

The account command deadline is three seconds with a 64 KiB UTF-8 cap and at most 100 roster rows. The secondary selected-account request has a six-second deadline. The inventory request has a separate twenty-second deadline to combine its bounded sources. Native reads have a three-second deadline, 512 KiB cap and 200-tab limit. Policy JSON retains its 10,000 UTF-16-unit setting bound. See [identity resolution](identity-resolution.md) for eligibility and observation limits.

The developer wrapper disables profile-selected AOT execution and removes an inherited `ORCA_USER_DATA_PATH` for local stand-ins. Actual account readers are replaced with synthetic fixtures in tests. The clean runtime artifact deliberately excludes `.check` scenarios, tests, docs, WebP/SVG originals, package manifests and `node_modules`. It includes the two brand PNGs, provider icons, cover, MIT license and provider notice. Build does not bundle or transform runtime TypeScript.
