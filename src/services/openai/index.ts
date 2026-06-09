import type { AiProvider } from "../../types";
import { config } from "../../lib/config";
import { logger } from "../../lib/logger";
import { OpenAiProvider } from "./client";
import { MockAiProvider } from "./mock";

let provider: AiProvider | undefined;

// Mocked unless USE_REAL_APIS=true (CLAUDE.md §8/§10) — never spend tokens by default.
export function getAiProvider(): AiProvider {
  if (!provider) {
    provider = config.useRealApis
      ? new OpenAiProvider(config.openai)
      : new MockAiProvider();
    logger.info({ real: config.useRealApis }, "AI provider initialized");
  }
  return provider;
}
