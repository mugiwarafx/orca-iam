import { parsePolicy, parsePolicyJson, POLICY_JSON_MAX_LENGTH, type Policy, type ProviderRule } from "./policy.ts";

function projectIdentifier(value: unknown): string {
  if (typeof value !== "string" || !value.length || value.length > 256 || /[^!-~]/.test(value)) throw new Error("Invalid project policy");
  return value;
}

export function projectProvidersJson(policy: Policy, projectId: string): Readonly<{ configured: boolean; providersJson: string }> {
  try {
    projectIdentifier(projectId);
    const project = policy.projects.find((row) => row.projectId === projectId);
    const providers = project?.providers ?? [];
    const pretty = JSON.stringify(providers, null, 2);
    return Object.freeze({ configured: project !== undefined, providersJson: pretty.length <= POLICY_JSON_MAX_LENGTH ? pretty : JSON.stringify(providers) });
  } catch { throw new Error("Invalid project policy"); }
}

export function parseProjectProvidersJson(text: string): readonly ProviderRule[] {
  try {
    if (typeof text !== "string" || text.length > POLICY_JSON_MAX_LENGTH) throw new Error();
    if (!Array.isArray(JSON.parse(text))) throw new Error();
    const policy = parsePolicyJson(`{"version":1,"mode":"audit","projects":[{"projectId":"_","providers":${text}}]}`);
    if (policy.projects.length !== 1 || policy.projects[0]!.projectId !== "_") throw new Error();
    return policy.projects[0]!.providers;
  } catch { throw new Error("Invalid project policy"); }
}

export function upsertProjectPolicy(policy: Policy, projectId: string, providers: readonly ProviderRule[]): Policy {
  try {
    projectIdentifier(projectId);
    const project = { projectId, providers };
    const exists = policy.projects.some((row) => row.projectId === projectId);
    const projects = exists ? policy.projects.map((row) => row.projectId === projectId ? project : row) : [...policy.projects, project];
    const result = parsePolicy({ version: policy.version, mode: policy.mode, projects });
    if (JSON.stringify(result).length > POLICY_JSON_MAX_LENGTH) throw new Error();
    return result;
  } catch { throw new Error("Invalid project policy"); }
}
