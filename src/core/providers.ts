// Orca 1.4.312. Only these local asset names can reach the panel renderer.
// Aliases share an icon, but policy comparisons always use the original ID.
const PROVIDERS: Readonly<Record<string, readonly [string, string]>> = Object.freeze({
  "aider": ["aider-{theme}", "Aider"],
  "amp": ["amp", "Amp"],
  "ante": ["ante", "Ante"],
  "antigravity": ["antigravity", "Antigravity"],
  "aug": ["aug", "Auggie"],
  "autohand": ["autohand", "Autohand Code"],
  "claude": ["claude", "Claude"],
  "claude-agent-teams": ["claude", "Claude Agent Teams"],
  "cline": ["cline", "Cline"],
  "codebuddy": ["codebuddy", "CodeBuddy"],
  "codebuff": ["codebuff", "Codebuff"],
  "codex": ["openai-{theme}", "Codex"],
  "command-code": ["command-code", "Command Code"],
  "continue": ["continue", "Continue"],
  "copilot": ["copilot-{theme}", "GitHub Copilot"],
  "crush": ["crush", "Charm"],
  "cursor": ["cursor", "Cursor"],
  "cursor-agent": ["cursor", "Cursor"],
  "devin": ["devin", "Devin"],
  "droid": ["droid", "Droid"],
  "dsb": ["dsh", "DeepSeek"],
  "dsh": ["dsh", "DeepSeek Harness"],
  "freebuff": ["freebuff", "Freebuff"],
  "gemini": ["gemini", "Gemini"],
  "goose": ["goose", "Goose"],
  "grok": ["grok-{theme}", "Grok"],
  "hermes": ["hermes", "Hermes"],
  "jcode": ["jcode", "Jcode"],
  "kilo": ["kilo", "Kilocode"],
  "kimi": ["kimi", "Kimi"],
  "kiro": ["kiro", "Kiro"],
  "mimo-code": ["mimo-code", "MiMo Code"],
  "minimax-code": ["minimax-code", "MiniMax Code"],
  "mistral-vibe": ["mistral-vibe", "Mistral Vibe"],
  "muse": ["muse", "Muse"],
  "omp": ["omp", "OMP"],
  "openclaude": ["openclaude", "OpenClaude"],
  "openclaw": ["openclaw", "OpenClaw"],
  "opencode": ["opencode-{theme}", "OpenCode"],
  "opencode2": ["opencode-{theme}", "OpenCode 2"],
  "pi": ["pi-{theme}", "Pi"],
  "prime-agent": ["prime-agent", "Prime Agent"],
  "qoder": ["qoder", "Qoder CLI"],
  "qoder-cn": ["qoder", "Qoder CLI China"],
  "qwen-code": ["qwen-code", "Qwen Code"],
  "reasonix": ["reasonix", "Reasonix"],
  "rovo": ["rovo", "Rovo Dev"],
  "trae": ["trae", "Trae"],
  "zcode": ["zcode", "ZCode"],
});

export function knownProvider(value: unknown): value is string {
  return typeof value === "string" && Object.hasOwn(PROVIDERS, value);
}

export function providerOf(value: unknown): readonly [string, string] {
  return knownProvider(value) ? [value, PROVIDERS[value]![1]] : ["unknown", "AI agent"];
}

export function providerIconPath(provider: string, theme: "light" | "dark"): string | null {
  if (!knownProvider(provider)) return null;
  const icon = PROVIDERS[provider]![0].replace("{theme}", theme === "dark" ? "dark" : "light");
  return "assets/providers/" + icon + ".png";
}

export const providerAssets = Object.freeze([...new Set(
  Object.keys(PROVIDERS).flatMap((id) => [providerIconPath(id, "light")!, providerIconPath(id, "dark")!])
)].sort());
