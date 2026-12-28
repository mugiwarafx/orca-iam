# Agent inventory and account observations in v0.3

The panel lists terminal agents and saved open native chat tabs for the focused local project, across its local workspaces. It keeps the real tab title first, with provider and observed email beside it. Current-workspace highlighting is available. The supported APIs do not expose an exact active terminal or native tab, so working state is never used as a substitute.

Opening the panel or refreshing its list reads the public workspace, terminal and agent catalog. A scoped native metadata query adds native tab titles. The visible panel polls five seconds after each completed scan. Agent status and terminal changes can advance the next scan. Events are coalesced and a slow scan schedules at most one follow-up. **Detect accounts** enables manual checks for one project. The optional **Auto-detect accounts** switch stores one boolean in plugin settings. It defaults to off. When enabled, a visible panel gets the local project ID from a profile-free inventory scan before requesting profiles. A focus change clears displayed data and repeats this discovery step. A missing, malformed or unreadable setting never enables automatic account detection. The worker checks the expected project before reading profiles and revalidates focus and policy before returning results. Changing focus or policy invalidates pending results. Hiding the panel, disabling automatic detection or pressing **Stop detection** cancels outstanding reads and clears account observations. The launch hook and worker event handlers never initiate account reads. No observation is passed to the launch evaluator as trusted proof.

## Labels and confidence

| Label | Source and exact association | Practical limit |
| --- | --- | --- |
| **Last launch** | A native tab's saved host record supplies a managed Orca account ID. A fresh provider roster supplies that ID's current email. | The email is current roster metadata for the saved profile. It does not prove historic or present credentials. |
| **System profile now** | A Codex native launch record names the exact local system Codex home. The provider roster supplies eligible current system email metadata. | Current profile metadata cannot identify the credentials used by an earlier launch. Policy comparisons remain unknown even if the email matches or differs. |
| **Session profile** | A Claude live-session metadata file uniquely matches the public terminal's provider session ID and workspace. Its containing known profile maps to a fresh roster email. | This establishes the observed profile association, not token precedence or live authentication. |
| **Claude sign-in mismatch** | A terminal session or native chat maps to a saved Claude profile where Orca reports another login. | Both addresses stay hidden until you choose **Show emails**. The account stays unknown for policy checks. |
| **Claude sign-in required** | A managed native Claude launch maps to a profile that needs authentication. | IAM withholds the old email and leaves the account unknown. |
| **Unavailable** | No unique eligible association, missing metadata, unsupported runtime or failed read. | A global selected account never fills this gap. |

Codex terminal account attribution is unavailable. Other providers can appear in the inventory with their real names and titles, but have no account detector here. A Claude system profile is not inferred from a native receipt's route alone.

Red row warnings mean a known provider is excluded, its account list is empty, or an eligible observed managed/session profile mismatches the configured selectors. Missing identity stays unknown. A current system-profile mismatch stays a yellow **System profile differs** warning. These marks describe observations and do not revoke an existing agent or change the mode. A matching observation can coexist with an `identity-unverified` refusal for a new launch.

## Provider roster and selected-account source

The supported roster source is Orca's provider-specific `account list --agent claude --json` or `account list --agent codex --json`. The adapter constructs fixed arguments. Production uses `/Applications/Orca.app/Contents/Resources/bin/orca` and verifies its packaged executable layout. It never searches the current directory or accepts a path from the panel.

The child receives a small environment assembled from approved host values, including the active app profile pointer supplied by Orca's [worker environment builder](https://github.com/stablyai/orca/blob/v1.4.312/src/main/plugins/workers/parent-process/plugin-worker-env.ts). Remote selectors, credential variables, account-home overrides and Node options are excluded. A fixed system `PATH` and `ORCA_DISABLE_BUN_AOT_RUNTIME=1` avoid shell lookup and the profile-selected AOT executable. Each read has a three-second deadline, a shared **65,536 UTF-8-byte** parser/output cap and at most 100 account rows. Raw stdout, stderr, paths, usage, organization data and errors never reach the panel or status events.

A managed account ID means Orca's row ID. Provider organization, workspace, billing and subject identifiers are different namespaces. Roster parsing rejects ambiguous rows, repeated raw JSON member names and unsupported runtime metadata. The selected-account advisory remains a separate secondary check, with explicit reveal/copy controls. The roster path does not use `activeAccountId` to attribute a session.

Orca's own account-list implementation may read provider metadata and normalize or save local selections while answering. The provider-scoped command avoids the explicit stale-usage refresh used by unscoped listing, but this is not a promise of zero host bookkeeping effects. See the tagged [CLI command](https://github.com/stablyai/orca/blob/v1.4.312/src/cli/accounts/account.ts), [selection projection](https://github.com/stablyai/orca/blob/v1.4.312/src/cli/accounts/account-selection.ts) and [summary types](https://github.com/stablyai/orca/blob/v1.4.312/src/shared/agent-accounts/managed-account-types.ts).

## Native tab metadata

The stock public plugin API omits native account receipts. IAM therefore uses a narrow, version-sensitive local metadata adapter on macOS. `/usr/bin/sqlite3` opens the active profile's `agent-session-domain.db` with read-only, no-follow, safe and query-only flags. It joins `agent_session_tabs` to `agent_session_records` and returns only reviewed scalar projections. It never queries journal/transcript tables or returns a raw record.

The query is sent on stdin. Workspace paths do not appear in process arguments. Its environment contains only fixed system path and locale values. An exact raw workspace key is derived from the trusted local catalog's project ID and workspace path. Registered folder projects can use the native `git-worktree` location kind. Host and WSL fields must identify the local host. Duplicate raw record members, incompatible schemas, ambiguous IDs and scope mismatches refuse attribution.

The initial query projects titles and locations only. Detect adds saved launch/account fields. Claude acquired receipts must match the host, Orca session ID, scope and current lease observation fence. A live lease additionally needs the original acquisition fence and spawn-token equality. A retained receipt can follow a later released lease only through the host's recorded observed-through fence. Scope and token comparisons happen inside SQL and leave only booleans in stdout. Codex home-only records must match the exact system home or a uniquely known managed roster home. Arbitrary path prefixes do not establish identity.

The implementation follows the tagged [record contract](https://github.com/stablyai/orca/blob/v1.4.312/src/shared/agent-session/lifecycle/agent-session-record.ts) and [acquired-account checks](https://github.com/stablyai/orca/blob/v1.4.312/src/shared/agent-session/lifecycle/accounts/agent-session-acquired-account.ts). It caps the query at 200 tabs, stdout at 512 KiB and execution at three seconds. Missing databases, symlinks and unsupported layouts produce a fixed unavailable result. Local database metadata is mutable and is advisory throughout.

Read-only/query-only prevents SQL data changes. SQLite can still create or use WAL shared-memory coordination files while reading an active database, as described in its [read-only WAL documentation](https://www.sqlite.org/wal.html#read_only_databases). This adapter does not promise zero filesystem bookkeeping effects. It avoids immutable mode because the live host can change the database.

## Claude sign-in warnings

Orca can [report a different login in a saved profile](https://github.com/stablyai/orca/blob/v1.4.324/src/main/claude-accounts/selection/observed-claude-managed-login.ts). A native chat needs a validated managed account record or an exact, unique launch folder. A terminal needs a unique live session match. IAM excludes the conflicting account from ordinary email lookups, the selected-account check and account matching. Other profiles can still resolve.

**Show emails** requests a fresh check of the same local project, session and tab or terminal. Only the requesting panel receives the saved email and the reported sign-in for that warning. The pair stays separate from the inventory and status events. IAM clears it after 15 seconds, on **Hide emails**, when the panel is hidden or when the view changes. Background refreshes never request the pair. The two addresses may match if the organization differs.

Neither address proves which account handled a message. Orca [excludes restored sessions from the launch hook](https://github.com/stablyai/orca/blob/v1.4.324/src/shared/plugins/events/plugin-hook-payloads.ts). IAM never switches accounts or restarts sessions.

## Claude terminal profile metadata

After Detect, IAM reads only bounded `sessions/<pid>.json` metadata files beneath known Claude profile homes and the exact system profile. It does not open conversation JSONL, journals or credentials. A candidate must have a unique matching provider session ID, a live PID and a canonical working directory inside the exact catalog workspace. It does not inspect process arguments, environment or executable contents.

IAM recognizes optional metadata seen in Claude Code 2.1.357. `promptedAt` must be a finite, nonnegative number. `asksForConvertedSkills` can be a boolean or `null`. The `waitingFor` field must be a bounded string. IAM discards these fields after validation. If a session file has an unexpected shape, IAM shows **Account unavailable** for Claude terminals in that scan because it cannot rule out a second match in the unreadable file.

The reader refuses symlink roots/files, repeated JSON members, missing profile evidence and duplicate associations. It bounds profile roots, directory entries and metadata file bytes. PID reuse, inherited credentials and edits to local metadata are still outside the proof supplied by this observation. Account observations are never an authorization boundary.

## Verification and portability

Development checks use synthetic CLI executables, task-owned SQLite databases, fake session metadata and host responses. They cover actual subprocess output, scalar SQL projection, lease mismatches, raw member duplication, exact folder scopes, cancellation, limits, path handling, stale results and privacy canaries. Tests never query a personal account or session. Developer Orca checks remove an inherited active-profile pointer before executing stand-ins.

The runtime artifact has no development dependencies or fixtures. Its validation demonstrates import and stand-in render compatibility. The local metadata adapters are tested against Orca **1.4.312** contracts, not a stable public account API. Remote, WSL and other-platform attribution remains unavailable. No result establishes final authentication or expands enforcement beyond covered new CLI launches.
