# Reporting a security issue

[Report a vulnerability privately on GitHub](https://github.com/mugiwarafx/orca-iam/security/advisories/new). Please use this channel for suspected cross-project data exposure, unexpected credential access or a launch that bypasses a rule within the [documented hook coverage](docs/integration.md#launch-scope). If you are unsure whether the issue is sensitive, start here.

Please avoid public issues, discussions and pull requests until the problem has been assessed. Include only what is needed to reproduce it.

- Give the IAM version or commit, Orca version, operating system and installation method.
- Describe the launch type, provider and policy mode. Use a fictional project and a minimal synthetic policy.
- Explain the expected outcome, what happened and who could be affected.

Remove real emails, account IDs, project paths and titles. Keep tokens, environment dumps, raw logs, transcripts and profile databases out of the report, including attachments. If you think a credential was exposed, revoke or rotate it with the provider.

## Current scope

Please include whether the issue affects the [latest release](https://github.com/mugiwarafx/orca-iam/releases/latest) if you can check safely. Reports on older versions are welcome. Fixes target the current development branch.

IAM runs as a trusted worker. Its private panel shows profile observations that can change over time. Audit mode normally lets a launch continue and reports the decision. The launch hook covers new Orca-managed CLI launches only. See [account detection](docs/identity-resolution.md) and the [policy contract](docs/policy.md) for the limits of each check.
