import express from "express";
import { webhookRouter } from "./routes/webhook";
import { verifyRouter } from "./routes/verify";
import { fortnoxRouter } from "./routes/fortnox";
import { internalRouter } from "./routes/internal";

const app = express();

app.use("/webhooks", express.raw({ type: "*/*" }), webhookRouter);
app.use("/verify", express.urlencoded({ extended: false }), verifyRouter);
app.use("/fortnox", fortnoxRouter);
app.use("/internal", internalRouter);

app.get("/health", (_req, res) => {
  res.status(200).json({ status: "ok" });
});

export default app;
