import type { INestApplication } from "@nestjs/common";
import { raw } from "express";

export const STRIPE_TEST_WEBHOOK_PATH = "/api/cloud/billing/stripe-test/webhook";
export function stripeTestCloudEnabled(env = process.env): boolean {
  if (env.CLOUD_STRIPE_TEST_ENABLED !== "true") return false;
  if (env.SAAS_MODE !== "true") throw new Error("Stripe test billing requires explicit Cloud SAAS_MODE");
  return true;
}
/** Disabled OSS never evaluates/imports the commercial module. */
export function cloudTestImports(env = process.env) {
  if (!stripeTestCloudEnabled(env)) return [];
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return [require("../cloud/billing/stripe/cloud-stripe-test.module").CloudStripeTestModule];
}
/** Must run before global JSON parser. Shared by bootstrap and real HTTP QA. */
export function installStripeTestRawBody(app: INestApplication, env = process.env) {
  if (stripeTestCloudEnabled(env))
    app.use(STRIPE_TEST_WEBHOOK_PATH, raw({ type: "application/json", limit: "1mb", inflate: false }));
}
