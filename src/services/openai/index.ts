import type { AiProvider } from "../../types";
import { config } from "../../lib/config";
import { logger } from "../../lib/logger";
import { OpenAiProvider } from "./client";
import { MockAiProvider } from "./mock";

let provider: AiProvider | undefined;

// Mocked unless USE_REAL_APIS=true (CLAUDE.md §8/§10) — never spend tokens by default.
export function getAiProvider(): AiProvider {
  if (!provider) {
    // analyzeInvoice catches AI failures and falls back to the deterministic
    // verdict, but a missing key in real mode is a misconfiguration worth
    // surfacing — fall back to the deterministic mock and say so loudly.
    if (config.useRealApis && !config.openai.apiKey) {
      logger.warn(
        "USE_REAL_APIS=true but OPENAI_API_KEY is missing — AI falls back to the deterministic mock",
      );
    }
    const useReal = config.useRealApis && Boolean(config.openai.apiKey);
    provider = useReal
      ? new OpenAiProvider(config.openai)
      : new MockAiProvider();
    logger.info({ real: useReal }, "AI provider initialized");
  }
  return provider;
}
