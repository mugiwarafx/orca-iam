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
  <a href="https://orca.dev/plugins/mugiwarafx/orca-iam">Open in Orca</a> ·
  <a href="#get-started">Get started</a> ·
  <a href="docs/policy.md">Policy guide</a> ·
  <a href="docs/identity-resolution.md">How detection works</a> ·
  <a href="#development">Development</a> ·
  <a href="CONTRIBUTING.md">Contribute</a>
</p>

See Claude and Codex profiles next to open conversations and set rules for each project.

[![IAM demo with sample accounts. Red marks a Claude profile outside the project rules. Amber means the current Codex profile differs and the original account is unknown.](assets/iam-cover.png)](https://orca.dev/plugins/mugiwarafx/orca-iam)

## Get started

Install IAM from the [Orca community catalog](https://orca.dev/plugins/mugiwarafx/orca-iam) or use the CLI to install the [latest GitHub release](https://github.com/mugiwarafx/orca-iam/releases/latest). The plugin requires Orca 1.4.312 or newer. Local account detection has been tested with the standard macOS app on 1.4.312.

```sh
orca plugin install mugiwarafx/orca-iam
```

1. Review the publisher, source and access Orca displays. IAM runs as a **trusted worker** with your user account's machine access. It requests `workspace:read`, `agent:read` and `settings:own`. If you trust the code, run the approval command Orca prints.
2. Open a local project and select **IAM** in the right sidebar. Choose **Detect accounts** for one project or turn on **Auto-detect accounts** for all local projects.
3. Choose **Set up policies** to [configure this project](#set-up-policies). IAM starts in **audit** mode with no project rules.

> [!IMPORTANT]
> Profile observations help you spot mismatches. Orca's launch hook cannot verify the login a new process will use. In **enforce** mode, an account allowlist blocks every covered launch for that provider, even when the panel shows a matching profile. Use **audit** for account checks. For provider-only enforcement, allow the provider with `"accounts": "any"`.
>
> The hook covers new Orca-managed CLI launches only. Native chats, resumes, restores, existing sessions and manual shell launches are outside its scope. Invalid settings or failed host lookups can block covered launches in either mode.

<details>
  <summary>Preview automatic detection across nine example agents</summary>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/iam-demo-dark.png">
    <img src="docs/iam-demo-light.png" width="337" alt="IAM with automatic detection on. Codex and Claude show sample emails. Seven other agents show provider icons and say that account detection is unavailable.">
  </picture>
</details>

## Update IAM

Click the version under **IAM** for update instructions. For a catalog install, open **Plugins → Updates** or choose **Update plugins automatically** in the Plugins menu. For a GitHub release install, run `orca plugin update mugiwarafx.iam` and review any access changes. Development folders reload when their local files change.

## See project agents

Focus a local workspace and open **IAM**. The list includes readable terminal agents and native chat tabs across that project's workspaces. Real tab or conversation titles lead each row, split panes stay separate, and UUIDs sit under **Agent details**. Rows in the current workspace are highlighted. Orca 1.4.312 does not expose an exact active-tab marker to plugins.

The panel refreshes about every five seconds while visible. Terminal changes and agent status events can trigger an earlier refresh. Slow reads finish before the next automatic refresh starts.

Turn on **Auto-detect accounts** to check supported profiles whenever you open IAM in any local project. The switch is off by default. Hiding IAM clears the displayed profiles and stops checks. Returning to the panel starts a fresh check for the focused local project.

For a one-project check, leave the switch off and press **Detect accounts**. **Recheck accounts** refreshes the results and **Stop detection** clears them. Hiding the panel or switching projects ends manual detection.

The panel uses bundled Orca icons for known agents, including Antigravity, Gemini, Cursor and Copilot. A logo identifies the provider. Profile detection covers supported Claude and Codex sessions only. Each email carries its source label:

| Label | What it describes |
| --- | --- |
| **Session profile** | Live Claude session metadata identifies a known profile. Its email comes from the current roster. |
| **Last launch** | A native chat's validated saved launch profile matches a current roster entry. |
| **System profile now** | A native Codex launch recorded the exact default profile. The email describes that profile today. |

**Claude sign-in mismatch** means Orca found a different sign-in in the profile linked to a terminal or native chat. Choose **Show emails** on that row to compare the saved profile with the sign-in Orca reports. **Hide emails** clears them immediately. They also disappear after 15 seconds or when you leave the panel.

**Claude sign-in required** means the saved profile for a native chat needs attention. Check the original account in Orca before sending another message. IAM cannot verify which credentials a running agent uses or intercept a restored conversation.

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

## What IAM checks

- **Launches.** IAM checks new Orca-managed CLI launches. Native chats, resumed sessions and commands typed in a shell can bypass the hook.
- **Accounts.** Profile labels help you spot unexpected accounts. IAM cannot verify the login before launch, switch accounts or stop a running agent.
- **Privacy.** IAM reads local metadata without opening credential files or transcripts. Orca stores any emails in your rules as ordinary plugin settings.

See [launch coverage](docs/integration.md#launch-scope), [account sources](docs/identity-resolution.md) and [design decisions](docs/design.md).

## Contributing

Found a bug or have an idea? Start with the [contribution guide](CONTRIBUTING.md) and [code of conduct](CODE_OF_CONDUCT.md). Use fictional accounts and project names in public examples.

For suspected data leaks or policy bypasses, follow the [security policy](SECURITY.md) before posting anything publicly.

## Development

Use Node.js 24 or newer and the Orca CLI **1.4.312** or later. IAM v0.3.5 was tested with Orca **1.4.324** on macOS. Orca loads TypeScript directly. There is no compilation or bundling step and there are no runtime package dependencies. The selected-account feature currently supports the standard macOS Orca app layout on stable 1.4 releases from 1.4.312, with the host's explicit profile pointer. Other layouts fail without guessing an executable or profile.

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

`dist/iam/` contains the manifest, runtime TypeScript/TSX, two brand PNGs, provider icons, catalog cover, license and third-party notices. Tests, scenarios, generated types, animation/SVG originals, guides and development dependencies stay in the source tree. Build refuses symlink sources and output ancestors. Direct `orca plugin inspect .` treats the whole development tree as install content, which includes dependency symlinks after `npm ci`. Use `npm run inspect` for the clean payload. Packaging remains local and does not enable the plugin.

## Brand assets

The fingerprint fin is supplied in six unchanged variants. The header uses the [agents animation](assets/brand/iam-agents.webp), with static dark/light marks for reduced motion. The [iris animation](assets/brand/iam-iris.webp) is the alternative. Both WebPs retain their dark tiles.

Open the [agents hover SVG](assets/brand/iam-hover-agents.svg) or [iris hover SVG](assets/brand/iam-hover-iris.svg) as a standalone browser document for hover and keyboard focus. README image embeds do not provide that SVG interaction. The [brand preview](docs/brand.html) brings together all six variants, including the [dark](assets/brand/iam-icona-negre.png) and [light](assets/brand/iam-icona-blanc.png) static marks.

## License

Orca IAM is available under the [MIT License](LICENSE). See [third-party notices](THIRD_PARTY_NOTICES.md) for the provider icons.
