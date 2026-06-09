import pino from "pino";

export const logger = pino({
  level: process.env.LOG_LEVEL ?? "info",
  base: { service: "shield-id" },
});

export type Logger = typeof logger;
