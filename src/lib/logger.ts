import pino from "pino";

export const logger = pino({
  level: process.env.LOG_LEVEL ?? "info",
  base: { service: "shield-id" },
  // Defence-in-depth: censor any structured field that could carry a magic-link
  // token. The call sites are the primary control and put dev links in the message
  // string, which redaction does not touch.
  redact: {
    paths: ["verifyUrl", "token", "*.token", "body", "*.body"],
    censor: "***",
  },
});

export type Logger = typeof logger;
