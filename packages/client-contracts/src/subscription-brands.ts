// LobeHub mono marks for subscription providers. Keep the names here so
// neither the host nor an SSH machine needs the client SVGs.
export const SUBSCRIPTION_BRANDS = [
  "Ai302",
  "AiHubMix",
  "Alibaba",
  "AlibabaCloud",
  "Anthropic",
  "Aws",
  "Azure",
  "AzureAI",
  "Baidu",
  "BaiduCloud",
  "Bailian",
  "Bedrock",
  "ByteDance",
  "Cerebras",
  "ChatGLM",
  "Claude",
  "Cline",
  "Cloudflare",
  "Cohere",
  "Copilot",
  "Cursor",
  "DeepInfra",
  "DeepSeek",
  "Doubao",
  "Fireworks",
  "Gemini",
  "Github",
  "GithubCopilot",
  "Google",
  "Grok",
  "Groq",
  "HuaweiCloud",
  "HuggingFace",
  "Hunyuan",
  "Kimi",
  "Kwaipilot",
  "LmStudio",
  "LongCat",
  "Meta",
  "Minimax",
  "Mistral",
  "ModelScope",
  "Moonshot",
  "Nebius",
  "NewAPI",
  "NousResearch",
  "Nvidia",
  "Ollama",
  "OpenAI",
  "OpenRouter",
  "Perplexity",
  "Poe",
  "Qwen",
  "SiliconCloud",
  "Spark",
  "Stepfun",
  "Tencent",
  "TencentCloud",
  "Together",
  "Trae",
  "Vercel",
  "VertexAI",
  "Volcengine",
  "Voyage",
  "Windsurf",
  "XAI",
  "ZAI",
  "ZenMux",
  "Zhipu",
];

const brands = new Map(SUBSCRIPTION_BRANDS.map((id) => [id.toLowerCase(), id]));
const providers = new Map([
  ["glm", "Zhipu"],
  ["智谱 glm", "Zhipu"],
  ["copilot", "GithubCopilot"],
  ["codex", "OpenAI"],
]);

/** Resolve only bundled marks. No gateway URL, file path or markup crosses the wire. */
export function subscriptionBrand(
  provider: string,
  icon?: unknown,
): string | undefined {
  const mark =
    typeof icon === "string" ? icon.toLowerCase().replace(/-color$/u, "") : "";
  const name = provider.toLowerCase();
  return (
    brands.get(mark) ??
    providers.get(name) ??
    brands.get(name.replaceAll(/[-.]/gu, "")) ??
    brands.get(name.split("-")[0] ?? "")
  );
}
