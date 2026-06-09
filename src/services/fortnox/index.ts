import type { FortnoxClient } from "../../types";
import { config } from "../../lib/config";
import { logger } from "../../lib/logger";
import { FortnoxApiClient } from "./client";
import { MockFortnoxClient } from "./mock";

let client: FortnoxClient | undefined;

// Mocked unless USE_REAL_APIS=true (CLAUDE.md §8/§10) — never write to Fortnox by default.
export function getFortnoxClient(): FortnoxClient {
  if (!client) {
    client = config.useRealApis
      ? new FortnoxApiClient(config.fortnox)
      : new MockFortnoxClient();
    logger.info({ real: config.useRealApis }, "Fortnox client initialized");
  }
  return client;
}
