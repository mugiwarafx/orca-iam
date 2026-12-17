<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: no-preference)" srcset="assets/brand/iam-agents.webp">
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/iam-icona-negre.png">
    <img src="assets/brand/iam-icona-blanc.png" width="168" height="168" alt="Orca IAM mark: an orca fin formed from fingerprint ridges.">
  </picture>
</p>

<h1 align="center">Orca IAM</h1>

<p align="center">
  <strong>Identity and Access Management for Orca</strong><br>
  Local project rules and private account checks.
</p>

<p align="center">
  <a href="https://github.com/mugiwarafx/orca-iam/releases/latest"><img src="https://img.shields.io/github/v/release/mugiwarafx/orca-iam?label=release&amp;color=2770b8" alt="Latest release"></a>
  <a href="https://github.com/mugiwarafx/orca-iam/actions/workflows/checks.yml"><img src="https://github.com/mugiwarafx/orca-iam/actions/workflows/checks.yml/badge.svg?branch=main&amp;event=push" alt="Node checks on main"></a>
  <a href="#get-started"><img src="https://img.shields.io/badge/Orca-%E2%89%A5%201.4.312-5865ad" alt="Requires Orca 1.4.312 or newer"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-357959" alt="MIT License"></a>
</p>

<p align="center">
  <a href="#get-started">Get started</a> ·
  <a href="docs/policy.md">Policy guide</a> ·
  <a href="docs/identity-resolution.md">How detection works</a> ·
  <a href="#development">Development</a> ·
  <a href="CONTRIBUTING.md">Contribute</a>
</p>

See which Claude and Codex profiles appear in your project's open conversations. Set provider and account rules for each project, then spot unexpected profiles without switching between tabs.

## Get started

Use the Orca CLI to install [v0.3.0](https://github.com/mugiwarafx/orca-iam/releases/tag/v0.3.0). The plugin requires Orca 1.4.312 or newer. Local account detection has been tested with the standard macOS app on 1.4.312.

```sh
orca plugin install mugiwarafx/orca-iam@v0.3.0
```

1. Review the publisher, source and access Orca displays. IAM runs as a **trusted worker** with your user account's machine access. It requests `workspace:read`, `agent:read` and `settings:own`. If you trust the code, run the approval command Orca prints.
2. Open a local project and select **IAM** in the right sidebar. Press **Detect accounts** to check profiles while the panel is visible.
3. Choose **Set up policies** to [configure this project](#set-up-policies). IAM starts in **audit** mode with no project rules.

> [!IMPORTANT]
> Profile observations help you spot mismatches. Orca's launch hook cannot verify the login a new process will use. In **enforce** mode, an account allowlist blocks every covered launch for that provider, even when the panel shows a matching profile. Use **audit** for account checks. For provider-only enforcement, allow the provider with `"accounts": "any"`.
>
> The hook covers new Orca-managed CLI launches only. Native chats, resumes, restores, existing sessions and manual shell launches are outside its scope. Invalid settings or failed host lookups can block covered launches in either mode.

<details>
  <summary>Preview the IAM panel with sample conversations and accounts</summary>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/iam-demo-dark.png">
    <img src="docs/iam-demo-light.png" width="340" alt="Nine example agents in audit mode. One Claude profile breaks a project rule and the current Codex system profile differs.">
  </picture>
</details>

## See project agents

Focus a local workspace and open **IAM**. The list includes readable terminal agents and native chat tabs across that project's workspaces. Real tab or conversation titles lead each row, split panes stay separate, and UUIDs sit under **Agent details**. Rows in the current workspace are highlighted. Orca 1.4.312 does not expose an exact active-tab marker to plugins.

Press **Detect accounts** to start scoped account detection while the panel is visible. **Recheck accounts** refreshes it, and **Stop detection** clears the account observations. Each email carries its source label:

| Label | What it describes |
| --- | --- |
| **Session profile** | Live Claude session metadata identifies a known profile. Its email comes from the current roster. |
| **Last launch** | A native chat's validated saved launch profile matches a current roster entry. |
| **System profile now** | A native Codex launch recorded the exact default profile. The email describes that profile today. |

A red **Policy mismatch** marks a denied provider, an empty allowlist, or a mismatch in a last-launch or session-profile observation. Missing or ambiguous data stays a warning. A system-profile mismatch also stays a warning because it describes current metadata. Matching an observed profile does not prove that the session uses an allowed login. See [account sources and limits](docs/identity-resolution.md).

The list is capped and paginated. A partial-snapshot notice means some workspaces, rows or metadata could not be included. Account observations stay in the private panel and never supply launch authorization.

## Set up policies

1. Focus the target local project and press **Set up policies** in IAM.
2. Edit **Project providers JSON**, or use **Fill Claude and Codex sample**. The optional sample email adds the same email selector for both providers. Without an email, the sample uses `"any"`.
3. Press **Validate project policy**, review it, then **Save project policy**.

The editor preserves the global mode and every other project. An absent project rule is unrestricted. Saving `[]` denies all providers in that project. If the project or policy changes during editing, reopen setup and validate again. The [policy guide](docs/policy.md) explains provider lists and account selectors.

Start in audit mode while reviewing rules. Nonempty account allowlists still refuse covered launches in enforce mode because the launch hook has no trusted identity proof, even when a displayed observation matches. Global mode and full JSON remain in **Settings → Plugins → Identity and Access Management for Orca → Policy JSON**.

## Policy example

The example project ID below is synthetic. For the full **Policy JSON** setting, focus the target workspace, open **Policy and account checks** in IAM and press **Show current project ID**. Copy the ID from the read-only field into `projectId`. Repeat the lookup after changing workspaces. A project-group folder may have no project ID. The inline project editor needs only the `providers` array.

```json
{
  "version": 1,
  "mode": "audit",
  "projects": [
    {
      "projectId": "11111111-1111-4111-8111-111111111111",
      "providers": [
        { "provider": "claude", "accounts": [{ "email": "engineer@example.org" }] },
        { "provider": "codex", "accounts": "any" }
      ]
    }
  ]
}
```

For this listed project, `claude` has an account allowlist. The current adapter cannot supply account proof, so that rule reports `identity-unverified`. `codex` allows any account and needs no proof. Any other provider is refused by the project's closed provider list. Audit turns these policy refusals into `would-deny` and continues the covered launch. Enforce blocks them. Invalid settings and host lookup failures block in both modes.

An empty `projects` list means no rules. A known project absent from the policy is unrestricted. An unresolved project with any rules present produces `project-unknown`. Empty `providers` or empty account arrays deny their respective scope. Multiple account selectors are alternatives, and the same selector may appear under several distinct projects. See [the policy contract](docs/policy.md) and the complete [examples](examples/).

For full policy editing, paste the JSON into **Settings → Plugins → Identity and Access Management for Orca → Policy JSON**. The setting, shared JSON parser and checker use the same limit of **10,000 UTF-16 code units**. Both the worker and checker reject repeated raw JSON member names, including escaped spellings of the same key. This repository's commands stop at local packaging and validation. Enabling a trusted worker in a real profile is a separate action.

## Check a selected account

In the IAM panel, focus a local project and choose **Claude** or **Codex** under **Account provider**. Press **Check selected account**. The result reports whether the observed selection matches the project's policy. It is separate from the latest launch outcome and never authorizes a restricted launch.

Account values are hidden initially. Turn on **Show account selectors** to select and copy the observed email or managed account ID into Policy JSON, then press **Clear result**. Changing the project, provider or policy clears or invalidates the snapshot. This selected-account check runs only on its button and is independent of **Detect accounts**.

The check invokes only Orca's provider-specific `account list --agent … --json` command, through a fixed packaged executable, filtered environment and bounded read. IAM does not inspect provider credential files or invoke provider auth commands. Orca itself may read and normalize saved metadata while listing accounts. Read [the identity source and trust boundary](docs/identity-resolution.md) for exact limits and failure behavior.

## Host integration and limits

The manifest's plugin ID is `iam` (the local key is `local.iam`). Orca reserves the `orca-` prefix for plugin IDs. It requests `workspace:read` for project context, `agent:read` for scoped agent lists and status events, and `settings:own` for its policy. The worker uses `agent.launch.before` with `onError: "deny"`. General status and events show fixed diagnostics and counts. Private panel requests can return project IDs, conversation titles and minimal account observations.

The adapter first joins the hook workspace ID to an exact `workspace.list` ID. Orca 1.4.312 often sends a raw `<repoId>::<worktreePath>` in the hook while listing that workspace under `identity:…`. For a typed worktree event only, the adapter may use the opaque `repoId` prefix after checking complete public project/workspace lists, a unique Git project and consistent known host ownership. It never compares or interprets the path suffix. Ambiguous, missing, truncated or unsupported mappings stay unknown. See [the integration and test matrix](docs/integration.md).

This is a policy guard for the declared hook surface, with a conservative refusal when it cannot verify scope. It is not a host admission boundary. Account detection reads only scoped Orca metadata and bounded Claude session metadata. It checks session PID liveness with signal 0. It does not read provider credentials, auth/config files or transcripts, inspect process arguments or environments, run `claude auth status`, select accounts, rewrite launches or manage sessions. The child CLI receives only approved host routing values and fixed safety settings. Provider names in the launch guard come from the hook's agent ID. The pure evaluator accepts an identity argument for future trusted adapters and synthetic tests. Passing an email to that function does not prove a real account.

This version does not implement native chat/turn enforcement, policy revocation of running sessions, restore/resume checks, account routing or switching, inherited project-group rules, command-wrapper detection, cross-host account attestation or a protected policy store. Orca settings remain editable by the user and trusted same-user code. A disabled, unloaded or bypassed plugin cannot enforce anything. Runtime hook timeouts and errors use the manifest's deny behavior, within Orca's documented hook dispatch coverage.

The configuration itself can contain personal account selectors. Orca stores it as an ordinary plugin setting. General feedback excludes selectors, commands, environment values, names and paths. The explicit private selection check keeps only a minimal in-memory observation, hidden until revealed. Tests use synthetic canaries and example-domain emails. Read [design and source attribution](docs/design.md) for related work, deliberate exclusions and future host requirements.

## Contributing

Found a bug or have an idea? Start with the [contribution guide](CONTRIBUTING.md) and [code of conduct](CODE_OF_CONDUCT.md). Use fictional accounts and project names in public examples.

For suspected data leaks or policy bypasses, follow the [security policy](SECURITY.md) before posting anything publicly.

## Development

Use Node.js 24 or newer and the Orca **1.4.312** CLI. Orca loads TypeScript directly. There is no compilation or bundling step and there are no runtime package dependencies. The selected-account feature currently supports the standard macOS Orca app layout on stable 1.4 releases from 1.4.312, with the host's explicit profile pointer. Other layouts fail without guessing an executable or profile.

```sh
npm ci --ignore-scripts
npm run check
npm run policy:check -- examples/audit.json
```

`npm run check` generates local Orca types, checks strict TypeScript, validates and checks the source, runs the Node and Orca tests, then builds, inspects and checks a clean runtime artifact. Tests and panel checks use local stand-in hosts. These commands do not install or load the plugin. Orca's check/test commands execute this folder's code on the machine, so use them on a checkout you trust.

The command wrapper honors `ORCA_CLI_COMMAND`, then `ORCA_DEV_REPO_ROOT` (`orca-dev`), otherwise `orca` on macOS/Windows or `orca-ide` on Linux. It sets background launch and disables profile-selected AOT execution, removes an inherited active-profile pointer for stand-ins, and uses no shell interpolation. For a nonstandard installation, set `ORCA_CLI_COMMAND` to the executable's full path.

| Command | Purpose |
| --- | --- |
| `npm run types` | Generate `.orca/types/` from this Orca installation. |
| `npm run typecheck` | Strict, no-output TypeScript check using those types. |
| `npm run validate` | Offline manifest and local source validation. |
| `npm run check:plugin` | Orca validation and stand-in panel render checks. |
| `npm test` | Core and independent Node QA, including schema, synthetic CLI subprocesses, privacy and safe packaging. |
| `npm run test:plugin` | Worker and panel integration tests with `orca/testing`. |
| `npm run build` | Package reviewed runtime files and brand assets into ignored `dist/iam/`. No transpilation. |
| `npm run inspect` | Rebuild and inspect that clean artifact's contributions and access. |
| `npm run validate:artifact` | Validate `dist/iam/` after building it. |
| `npm run check:artifact` | Render-check `dist/iam/` after building it. |
| `npm run policy:check -- <file.json>` | Validate a policy with the schema and parser, including the setting's size limit. |

`dist/iam/` contains the manifest, runtime TypeScript/TSX, two brand PNGs, three provider PNGs, catalog cover, license and third-party notices. Tests, scenarios, generated types, animation/SVG originals, guides and development dependencies stay in the source tree. Build refuses symlink sources and output ancestors. Direct `orca plugin inspect .` treats the whole development tree as install content, which includes dependency symlinks after `npm ci`. Use `npm run inspect` for the clean payload. Packaging remains local and does not enable the plugin.

## Brand assets

The fingerprint fin is supplied in six unchanged variants. The header uses the [agents animation](assets/brand/iam-agents.webp), with static dark/light marks for reduced motion. The [iris animation](assets/brand/iam-iris.webp) is the alternative. Both WebPs retain their dark tiles.

Open the [agents hover SVG](assets/brand/iam-hover-agents.svg) or [iris hover SVG](assets/brand/iam-hover-iris.svg) as a standalone browser document for hover and keyboard focus. README image embeds do not provide that SVG interaction. The [brand preview](docs/brand.html) brings together all six variants, including the [dark](assets/brand/iam-icona-negre.png) and [light](assets/brand/iam-icona-blanc.png) static marks.

## License

Orca IAM is available under the [MIT License](LICENSE). See [third-party notices](THIRD_PARTY_NOTICES.md) for the provider icons.
