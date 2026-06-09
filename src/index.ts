import app from "./app";
import { config } from "./lib/config";
import { logger } from "./lib/logger";

app.listen(config.port, () => {
  logger.info(
    { port: config.port, useRealApis: config.useRealApis },
    "Shield-ID listening",
  );
});
