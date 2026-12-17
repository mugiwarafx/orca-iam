# Policy version 1

[policy.schema.json](../schema/policy.schema.json) is JSON Schema draft 2020-12. The runtime entry points in [policy.ts](../src/core/policy.ts) are `parsePolicyJson(text: string): Policy` for raw JSON text, `parsePolicy(value: unknown): Policy` for decoded data, and `evaluate(policy, input): Decision`. Both parsers return a new deeply frozen snapshot and perform no I/O.

The schema covers the shape and string bounds. Call the parser after schema validation: it also rejects repeated project IDs, repeated provider IDs within a project and repeated account selectors after email normalization. Standard JSON Schema cannot enforce uniqueness by those selected keys. Input objects and arrays must be plain decoded JSON data. Accessors, sparse arrays, symbols and extra object properties are refused. All parser failures use the fixed `Invalid IAM policy` message.

JSON text must have unique member names. `parsePolicyJson` rejects repeated raw members anywhere in the document, including an escaped name equal to an earlier one. It uses `JSON.parse` for syntax, validates the decoded policy, then compares unquoted member separators with the validated object's member count. This catches members that `JSON.parse` discarded. Both the worker and developer checker use this entry point.

By contrast, `parsePolicy(JSON.parse(text))` receives only the surviving values and cannot recover discarded raw members. Schema validation on decoded data has the same limitation. Keep the raw-text entry point at input boundaries. Semantic duplicate project/provider/selector checks remain necessary even when every JSON member name is unique.

## Fields

| Field | Accepted value |
| --- | --- |
| `version` | Number `1`. |
| `mode` | `"audit"` or `"enforce"`. |
| `projects` | Array of `{ "projectId", "providers" }` objects. |
| `projectId` | Exact opaque project ID returned by Orca, not a project label, workspace ID or path. |
| `providers` | Array of `{ "provider", "accounts" }` objects. A listed project allows only listed providers. |
| `provider` | Exact, case-sensitive agent/provider ID, such as `claude` or `codex`. No alias resolution. |
| `accounts` | `"any"`, or an array of account selector objects. |
| Account selector | Exactly one of `{ "accountId": "…" }` or `{ "email": "…" }`. Unknown fields and a selector containing both keys are invalid. |

Project, provider and account IDs contain 1–256 ASCII graphic characters. Matching is exact and case-sensitive. No whitespace trimming, path resolution, expansion or wildcard matching occurs. An ID containing `*` is a literal ID.

Emails use ASCII dot-atom local parts (at most 64 characters), DNS labels (at most 63 each), at least two domain labels and at most 254 characters overall. The whole email is lowercased for matching. Quoted addresses, Unicode addresses, IP literals and whitespace-padded values are unsupported. These choices are a local policy comparison format, not an assertion that all other valid email syntax is invalid generally.

The Orca setting, `parsePolicyJson` and developer checker share a limit of **10,000 UTF-16 code units** of JSON text, the same as JavaScript string `length`. Schema validation and `parsePolicy` operate on decoded data and have no raw-text size to inspect. No runtime dependencies or remote schema fetches are required.

## Decisions

Evaluate only a policy returned by `parsePolicy`. Input is `{ projectId: string | null, provider: string, identity?: { accountId?: string, email?: string } }`. The evaluator validates this data, then chooses the project before looking up its provider and account rule.

| Situation | Reason | Result before audit conversion |
| --- | --- | --- |
| Invalid input context | `input-invalid` | Refuse. |
| No project rules | `no-rules` | Allow. |
| Rules exist and project context is `null` | `project-unknown` | Refuse. |
| Known project ID is unlisted | `project-unrestricted` | Allow. |
| Listed project omits the provider, including `providers: []` | `provider-denied` | Refuse. |
| Provider has `accounts: "any"` | `account-unrestricted` | Allow, without account proof. |
| Provider has `accounts: []` | `accounts-denied` | Refuse, including when identity is absent. |
| Restricted nonempty account list and no usable proof | `identity-unverified` | Refuse. |
| Restricted account list and malformed supplied proof | `identity-invalid` | Refuse. |
| Trusted proof matches any selector | `account-allowed` | Allow. |
| Trusted proof matches no selector | `account-denied` | Refuse. |

A refusal has `effect: "deny"` in enforce mode or `effect: "would-deny"` in audit mode. Allowed results have `effect: "allow"` in either mode. Results contain only `effect` and a fixed `reason`. They do not repeat input values. The adapter treats invalid configuration and failed host calls as hard denials in both modes, outside this pure evaluator.

An account ID matches an `accountId` selector and an email matches an `email` selector. If both fields are supplied and valid, either matching selector can allow the launch. Any present malformed field invalidates proof for a restricted account list, even if the other field would match. An account-ID string that happens to look like an email does not match an email selector.

## Trust boundary

`identity` is a seam for an adapter that can prove the identity bound to the actual launch. It is not an account detector. A caller can claim any email when calling a pure function. That establishes only what decision such a claim would produce.

The shipping Orca adapter supplies no identity because the supported launch hook has no trustworthy final account receipt. It does not trust values in `command`, `env`, the focused project's configuration, a global selected-account label or a provider login probe. Every nonempty account allowlist consequently refuses in enforce mode, even if the user expects their selected account to match. Audit reports the same missing-proof reason and allows the covered launch to continue.

The [account observations](identity-resolution.md) and selected-account check use separate comparators. These observations are never passed to `evaluate` as launch proof. A matching observed profile and an `identity-unverified` launch refusal can therefore appear together correctly.

Provider-only rules can be used today on a resolved project. They test the host's `event.agent` value, not the executable or authentication method behind an arbitrary wrapper command. Projects absent from the policy remain unrestricted. Add a rule explicitly for every project that needs restrictions.

## Set up policies in the panel

Focus a local project workspace and choose **Set up policies**. The editor reads only that project's provider array. Edit the array, choose **Validate**, then explicitly **Save** the validated draft. The project ID comes from the trusted catalog rather than an editable field. Other projects and the existing audit/enforce mode are preserved. A new draft does not enable enforce mode.

For example, this provider array allows new covered Claude launches without account restrictions and refuses Codex launches in enforce mode:

```json
[
  { "provider": "claude", "accounts": "any" }
]
```

An absent project rule is unrestricted. Saving `[]` creates a listed project with no permitted providers. An account list such as `[{ "email": "member@example.org" }]` requires launch proof that the hook currently lacks. In audit it reports `would-deny`. In enforce it refuses new covered launches even when Detect shows a matching profile.

The editor rejects invalid/duplicate JSON, expired drafts, changed focus and observed concurrent settings changes. Validation binds the exact draft and expires after one minute. The read draft expires after five minutes. Save rereads scope and the whole setting before its final write. Orca's Settings API has no compare-and-set primitive, so an unobserved write in the final host-call interval cannot be made atomic. The setting remains ordinary local configuration.

The whole merged setting must fit 10,000 UTF-16 code units. The full **Policy JSON** setting and developer checker remain available for whole-policy mode changes or removing a project rule.
