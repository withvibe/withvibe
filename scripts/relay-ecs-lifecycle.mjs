#!/usr/bin/env node
// Reference operator relay: stdin is ONE original EventBridge event. The
// durable queue consumer must ack its message ONLY after this exits zero.
// This script does not create EventBridge/SQS/IAM resources or run itself.
import { createHmac } from "node:crypto";
import { stdin } from "node:process";

async function main() {
  const secret = process.env.COMPUTE_LIFECYCLE_RELAY_SECRET;
  const endpoint = new URL(process.env.COMPUTE_LIFECYCLE_RELAY_URL ?? "");
  if (!secret || Buffer.byteLength(secret) < 32) throw new Error("Missing operator relay signing configuration");
  if (endpoint.protocol !== "https:" && !(endpoint.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname))) throw new Error("Relay endpoint requires HTTPS");
  const chunks = [];
  let bytes = 0;
  for await (const chunk of stdin) {
    bytes += Buffer.byteLength(chunk);
    if (bytes > 256 * 1024) throw new Error("Lifecycle event exceeds relay limit");
    chunks.push(chunk);
  }
  const payload = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
  const event = JSON.parse(payload);
  if (event.source !== "aws.ecs" || event["detail-type"] !== "ECS Task State Change") throw new Error("Unsupported event source");
  const timestamp = String(Date.now());
  const signature = createHmac("sha256", secret).update(`${timestamp}.${payload}`).digest("hex");
  const response = await fetch(endpoint, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ payload, timestamp, signature }), signal: AbortSignal.timeout(10000), redirect: "error",
  });
  if (!response.ok) throw new Error(`Relay delivery failed (${response.status}); retain/retry queue message`);
  console.log("Lifecycle event durably acknowledged");
}
main().catch(() => { console.error("Lifecycle relay failed; retain queue message for retry (configuration/event/delivery needs review)"); process.exitCode = 1; });
