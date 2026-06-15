import express from "express";
import { webhookRouter } from "./routes/webhook";
import { stripeWebhookRouter } from "./routes/stripe-webhook";
import { verifyRouter } from "./routes/verify";
import { fortnoxRouter } from "./routes/fortnox";
import { onboardingRouter } from "./routes/onboarding";
import { internalRouter } from "./routes/internal";

const app = express();

// Stripe-specific mount registered before the generic /webhooks one so a request
// to /webhooks/stripe hits express.raw exactly once (both need the raw body).
app.use("/webhooks/stripe", express.raw({ type: "*/*" }), stripeWebhookRouter);
app.use("/webhooks", express.raw({ type: "*/*" }), webhookRouter);
app.use("/verify", express.urlencoded({ extended: false }), verifyRouter);
app.use("/fortnox", fortnoxRouter);
app.use("/onboarding", onboardingRouter);
app.use("/internal", internalRouter);

app.get("/health", (_req, res) => {
  res.status(200).json({ status: "ok" });
});

export default app;
