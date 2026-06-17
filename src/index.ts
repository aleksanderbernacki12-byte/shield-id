import app from "./app";
import { config } from "./lib/config";
import { logger } from "./lib/logger";
import { assertRuntimeConfig } from "./lib/startup-checks";

// Fail-closed before binding the port: a misconfigured prod must crash loudly, not
// silently run on mocks or accept unsigned webhooks.
try {
  assertRuntimeConfig(config);
} catch (err) {
  logger.error({ err }, "Startup configuration check failed — exiting");
  process.exit(1);
}

app.listen(config.port, () => {
  logger.info(
    { port: config.port, useRealApis: config.useRealApis },
    "Shield-ID listening",
  );
});
