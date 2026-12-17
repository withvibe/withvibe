#!/usr/bin/env node
// Operator-run durable EventBridge -> SQS -> signed API inbox consumer.
// Does not create cloud resources, change policies or launch environments.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHmac } from "node:crypto";
import { pathToFileURL } from "node:url";
const exec = promisify(execFile);

export function readConsumerConfig(env = process.env) {
  const region = env.COMPUTE_LIFECYCLE_AWS_REGION;
  const profile = env.COMPUTE_LIFECYCLE_AWS_PROFILE;
  const account = env.COMPUTE_LIFECYCLE_ACCOUNT_ID;
  const queue = new URL(env.COMPUTE_LIFECYCLE_QUEUE_URL ?? "");
  const endpoint = new URL(env.COMPUTE_LIFECYCLE_RELAY_URL ?? "");
  const secret = env.COMPUTE_LIFECYCLE_RELAY_SECRET;
  const probeEndpoint = env.COMPUTE_LIFECYCLE_PROBE_URL ? new URL(env.COMPUTE_LIFECYCLE_PROBE_URL) : null;
  const clusterArn = env.COMPUTE_LIFECYCLE_CLUSTER_ARN ?? null;
  if (!region || !/^[a-z]{2}(-[a-z]+)+-\d$/.test(region) || !profile || !account || !/^\d{12}$/.test(account)) throw new Error("Explicit operator account, region and named AWS profile required");
  if (queue.protocol !== "https:" || queue.hostname !== `sqs.${region}.amazonaws.com` || queue.username || queue.password || queue.port || queue.search || queue.hash || !new RegExp(`^/${account}/[A-Za-z0-9_-]+(?:\\.fifo)?$`).test(queue.pathname)) throw new Error("Queue must belong to the explicit operator account and region");
  if (!secret || Buffer.byteLength(secret) < 32 || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || (endpoint.protocol !== "https:" && !(endpoint.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname)))) throw new Error("Explicit signed relay endpoint configuration required");
  if (probeEndpoint && (probeEndpoint.origin !== endpoint.origin || probeEndpoint.pathname !== "/api/internal/compute/lifecycle-events/probe" || endpoint.pathname !== "/api/internal/compute/lifecycle-events" || probeEndpoint.username || probeEndpoint.password || probeEndpoint.search || probeEndpoint.hash || !new RegExp(`^arn:aws:ecs:${region}:${account}:cluster/[A-Za-z0-9_-]+$`).test(clusterArn ?? ""))) throw new Error("Probe requires same-origin fixed endpoint and explicit matching operator cluster");
  return { region, profile, account, queue, endpoint, secret, probeEndpoint, clusterArn };
}

export function createAwsCli(config, { execute = exec, command = "aws", prefixArgs = [] } = {}) {
  return async args => {
    const { stdout } = await execute(command, [...prefixArgs, ...args, "--region", config.region, "--profile", config.profile, "--output", "json", "--cli-connect-timeout", "5", "--cli-read-timeout", "30"], { maxBuffer: 4 * 1024 * 1024, timeout: 45_000 });
    return stdout.trim() ? JSON.parse(stdout) : {};
  };
}

export async function verifyConsumerAccount(config, aws) {
  const identity = await aws(["sts", "get-caller-identity"]);
  if (identity.Account !== config.account) throw new Error("Configured lifecycle profile belongs to another account; refusing queue access");
}

export async function deliverMessage(config, message, { aws, request = fetch, now = Date.now }) {
  const payload = message?.Body;
  if (typeof payload !== "string" || Buffer.byteLength(payload) > 256 * 1024 || typeof message.ReceiptHandle !== "string" || !message.ReceiptHandle || message.ReceiptHandle.length > 4096) throw new Error("Invalid lifecycle queue message");
  const event = JSON.parse(payload);
  if (!event || event.account !== config.account || event.region !== config.region) throw new Error("Unexpected lifecycle event identity");
  let endpoint;
  if (event.source === "aws.ecs" && event["detail-type"] === "ECS Task State Change") endpoint = config.endpoint;
  else if (event.source === "withvibe.lifecycle.probe" && event["detail-type"] === "WithVibe Lifecycle Transport Probe" && config.probeEndpoint && event.detail?.clusterArn === config.clusterArn) endpoint = config.probeEndpoint;
  else throw new Error("Unsupported lifecycle event destination");
  const timestamp = String(now());
  const signature = createHmac("sha256", config.secret).update(`${timestamp}.${payload}`).digest("hex");
  const response = await request(endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ payload, timestamp, signature }), signal: AbortSignal.timeout(10_000), redirect: "error" });
  if (!response.ok || response.status < 200 || response.status >= 300) throw new Error("Lifecycle relay did not durably acknowledge message");
  // ACK means the API committed the original event to its durable inbox.
  // Processing/review is asynchronous. Failed deletion safely redelivers.
  await aws(["sqs", "delete-message", "--queue-url", config.queue.href, "--receipt-handle", message.ReceiptHandle]);
}

export async function consumeBatch(config, dependencies) {
  const { aws, log = console } = dependencies;
  // One serial delivery fits the visibility window: HTTP <=10s plus CLI <=45s.
  // A batch of ten processed serially could leave its tail invisible/in-flight
  // beyond 60s and exhaust redrive attempts before this worker reaches it.
  const batch = await aws(["sqs", "receive-message", "--queue-url", config.queue.href, "--max-number-of-messages", "1", "--wait-time-seconds", "20", "--visibility-timeout", "60"]);
  if (batch.Messages !== undefined && !Array.isArray(batch.Messages)) throw new Error("Invalid lifecycle queue batch");
  for (const message of batch.Messages ?? []) {
    try { await deliverMessage(config, message, dependencies); }
    catch { log.error("Lifecycle delivery not acknowledged; message retained for redelivery/DLQ"); }
  }
}

export async function main() {
  const config = readConsumerConfig();
  const aws = createAwsCli(config);
  await verifyConsumerAccount(config, aws);
  let stopping = false;
  const stop = () => { stopping = true; };
  process.on("SIGTERM", stop); process.on("SIGINT", stop);
  console.log("Operator lifecycle queue identity verified; durable consumption started");
  try {
    while (!stopping) {
      try { await consumeBatch(config, { aws }); }
      catch {
        console.error("Lifecycle queue unavailable; no message acknowledgement performed");
        await new Promise(resolve => setTimeout(resolve, 5_000));
      }
    }
  } finally { process.off("SIGTERM", stop); process.off("SIGINT", stop); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => { console.error("Lifecycle consumer failed; check explicit operator configuration and account identity"); process.exitCode = 1; });
}
