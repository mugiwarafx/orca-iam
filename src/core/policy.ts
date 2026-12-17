export type AccountSelector =
  | Readonly<{ accountId: string; email?: never }>
  | Readonly<{ email: string; accountId?: never }>;

export type ProviderRule = Readonly<{
  provider: string;
  accounts: "any" | readonly AccountSelector[];
}>;

export type ProjectRule = Readonly<{
  projectId: string;
  providers: readonly ProviderRule[];
}>;

export type Policy = Readonly<{
  version: 1;
  mode: "audit" | "enforce";
  projects: readonly ProjectRule[];
}>;

export type LaunchInput = Readonly<{
  projectId: string | null;
  provider: string;
  /** Only a trusted adapter's proof bound to this launch belongs here. */
  identity?: Readonly<{ accountId?: string; email?: string }>;
}>;

export type DecisionReason =
  | "no-rules"
  | "project-unrestricted"
  | "project-unknown"
  | "provider-denied"
  | "account-unrestricted"
  | "accounts-denied"
  | "identity-unverified"
  | "identity-invalid"
  | "account-denied"
  | "account-allowed"
  | "input-invalid";

export type Decision = Readonly<{
  effect: "allow" | "deny" | "would-deny";
  reason: DecisionReason;
}>;

export const POLICY_JSON_MAX_LENGTH = 10_000;

const EMAIL = /^(?=[^@]{1,64}@)[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?![\s\S])/;

function invalid(): never {
  throw new Error("Invalid IAM policy");
}

function fields(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid();
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) invalid();
  const result: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || (!required.includes(key) && !optional.includes(key))) invalid();
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) invalid();
    result[key] = descriptor.value;
  }
  if (required.some((key) => !Object.hasOwn(result, key))) invalid();
  return result;
}

function items(value: unknown): unknown[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) invalid();
  const length = Object.getOwnPropertyDescriptor(value, "length")?.value as number;
  if (Reflect.ownKeys(value).length !== length + 1) invalid();
  const result: unknown[] = [];
  for (let index = 0; index < length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) invalid();
    result.push(descriptor.value);
  }
  return result;
}

function identifier(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 256 || /[^!-~]/.test(value)) {
    invalid();
  }
  return value;
}

function emailAddress(value: unknown): string {
  if (typeof value !== "string" || value.length > 254 || !EMAIL.test(value)) invalid();
  return value.toLowerCase();
}

function accountSelectors(value: unknown): "any" | readonly AccountSelector[] {
  if (value === "any") return value;
  const seen = new Set<string>();
  const accounts = items(value).map((item): AccountSelector => {
    const selector = fields(item, [], ["accountId", "email"]);
    if (Object.keys(selector).length !== 1) invalid();
    const account = Object.hasOwn(selector, "accountId")
      ? { accountId: identifier(selector.accountId) }
      : { email: emailAddress(selector.email) };
    const key = "accountId" in account ? `id:${account.accountId}` : `email:${account.email}`;
    if (seen.has(key)) invalid();
    seen.add(key);
    return Object.freeze(account);
  });
  return Object.freeze(accounts);
}

/** Returns an immutable normalized snapshot. All invalid input has one sanitized error. */
export function parsePolicy(value: unknown): Policy {
  try {
    const raw = fields(value, ["version", "mode", "projects"]);
    if (raw.version !== 1 || (raw.mode !== "audit" && raw.mode !== "enforce")) invalid();
    const seenProjects = new Set<string>();
    const projects = items(raw.projects).map((item): ProjectRule => {
      const project = fields(item, ["projectId", "providers"]);
      const projectId = identifier(project.projectId);
      if (seenProjects.has(projectId)) invalid();
      seenProjects.add(projectId);
      const seenProviders = new Set<string>();
      const providers = items(project.providers).map((item): ProviderRule => {
        const rule = fields(item, ["provider", "accounts"]);
        const provider = identifier(rule.provider);
        if (seenProviders.has(provider)) invalid();
        seenProviders.add(provider);
        return Object.freeze({ provider, accounts: accountSelectors(rule.accounts) });
      });
      return Object.freeze({ projectId, providers: Object.freeze(providers) });
    });
    return Object.freeze({ version: 1, mode: raw.mode, projects: Object.freeze(projects) });
  } catch {
    throw new Error("Invalid IAM policy");
  }
}

function memberCount(value: unknown): number {
  if (value === null || typeof value !== "object") return 0;
  const array = Array.isArray(value);
  const children: unknown[] = array ? value : Object.values(value);
  return (array ? 0 : children.length) + children.reduce<number>((count, child) => count + memberCount(child), 0);
}

/** Parse bounded JSON text while rejecting repeated object member names at any level. */
export function parsePolicyJson(text: string): Policy {
  try {
    if (typeof text !== "string" || text.length > POLICY_JSON_MAX_LENGTH) invalid();
    const policy = parsePolicy(JSON.parse(text));
    let quoted = false;
    let escaped = false;
    let members = 0;
    // Valid JSON has one unquoted colon per member. JSON.parse discards repeated names.
    for (const character of text) {
      if (quoted) {
        if (escaped) escaped = false;
        else if (character === "\\") escaped = true;
        else if (character === '"') quoted = false;
      } else if (character === '"') quoted = true;
      else if (character === ":") members += 1;
    }
    if (members !== memberCount(policy)) invalid();
    return policy;
  } catch {
    throw new Error("Invalid IAM policy");
  }
}

function refusal(policy: Policy, reason: DecisionReason): Decision {
  return { effect: policy.mode === "audit" ? "would-deny" : "deny", reason };
}

/** Evaluate a parsed policy without resolving projects, reading credentials, or performing I/O. */
export function evaluate(policy: Policy, input: LaunchInput): Decision {
  let projectId: string | null;
  let provider: string;
  let proof: unknown;
  try {
    const context = fields(input, ["projectId", "provider"], ["identity"]);
    projectId = context.projectId === null ? null : identifier(context.projectId);
    provider = identifier(context.provider);
    proof = context.identity;
  } catch {
    return refusal(policy, "input-invalid");
  }
  if (policy.projects.length === 0) return { effect: "allow", reason: "no-rules" };
  if (projectId === null) return refusal(policy, "project-unknown");
  const project = policy.projects.find((rule) => rule.projectId === projectId);
  if (!project) return { effect: "allow", reason: "project-unrestricted" };
  const rule = project.providers.find((rule) => rule.provider === provider);
  if (!rule) return refusal(policy, "provider-denied");
  if (rule.accounts === "any") return { effect: "allow", reason: "account-unrestricted" };
  if (rule.accounts.length === 0) return refusal(policy, "accounts-denied");
  if (proof === undefined) return refusal(policy, "identity-unverified");
  let accountId: string | undefined;
  let email: string | undefined;
  try {
    const identity = fields(proof, [], ["accountId", "email"]);
    if (Object.hasOwn(identity, "accountId")) accountId = identifier(identity.accountId);
    if (Object.hasOwn(identity, "email")) email = emailAddress(identity.email);
  } catch {
    return refusal(policy, "identity-invalid");
  }
  if (accountId === undefined && email === undefined) return refusal(policy, "identity-unverified");
  const permitted = rule.accounts.some((selector) =>
    "accountId" in selector
      ? accountId !== undefined && selector.accountId === accountId
      : email !== undefined && selector.email === email,
  );
  return permitted ? { effect: "allow", reason: "account-allowed" } : refusal(policy, "account-denied");
}
