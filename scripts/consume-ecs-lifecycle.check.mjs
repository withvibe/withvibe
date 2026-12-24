#!/usr/bin/env node
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHmac } from "node:crypto";
import { readConsumerConfig, createAwsCli, verifyConsumerAccount, consumeBatch, deliverMessage } from "./consume-ecs-lifecycle.mjs";

// A real subprocess runs a fabricated AWS CLI. The HTTP dependency is a local
// in-memory handler, so this check needs no sockets, credentials or AWS binary.
const fixture = await mkdtemp(join(tmpdir(), "withvibe-lifecycle-consumer-check-"));
const scenarioPath = join(fixture, "scenario.json");
const tracePath = join(fixture, "trace.jsonl");
const cliPath = join(fixture, "fake-aws.mjs");
const logs = [];
const env = {
  COMPUTE_LIFECYCLE_AWS_REGION: "eu-west-1", COMPUTE_LIFECYCLE_AWS_PROFILE: "fixture-only",
  COMPUTE_LIFECYCLE_ACCOUNT_ID: "123456789012", COMPUTE_LIFECYCLE_QUEUE_URL: "https://sqs.eu-west-1.amazonaws.com/123456789012/fixture",
  COMPUTE_LIFECYCLE_RELAY_URL: "http://127.0.0.1:1/internal/compute/lifecycle-events",
  COMPUTE_LIFECYCLE_RELAY_SECRET: "fabricated-local-fixture-secret-32chars",
};
const config = readConsumerConfig(env);
const event = { id: "event-fixture", source: "aws.ecs", "detail-type": "ECS Task State Change", account: config.account, region: config.region, detail: { lastStatus: "STOPPED" } };
const payload = JSON.stringify(event, null, 2);
const message = { Body: payload, ReceiptHandle: "fixture-receipt" };
let requests = 0;
let status = 202;
let throwHttp = false;
const received = [];
const handler = async (url, options) => {
  requests++;
  assert.equal(String(url), config.endpoint.href); assert.equal(options.method, "POST");
  assert.equal(options.redirect, "error"); assert.equal(options.headers["content-type"], "application/json");
  assert.ok(options.signal instanceof AbortSignal);
  const body = JSON.parse(options.body);
  assert.equal(body.payload, payload, "original event bytes preserved through signed envelope");
  assert.equal(body.timestamp, "1000");
  assert.equal(body.signature, createHmac("sha256", config.secret).update(`1000.${payload}`).digest("hex"));
  received.push(body);
  if (throwHttp) throw new Error("fixture connection lost before ACK");
  return { ok: status >= 200 && status < 300, status };
};

async function configure(change = {}) {
  await writeFile(scenarioPath, JSON.stringify({ account: config.account, messages: [message], deleteFails: false, receiveFails: false, ...change }));
  await writeFile(tracePath, "");
  requests = 0; logs.length = 0;
}
async function trace() { return (await readFile(tracePath, "utf8")).trim().split("\n").filter(Boolean).map(JSON.parse); }
const aws = createAwsCli(config, { command: process.execPath, prefixArgs: [cliPath, scenarioPath, tracePath] });
const dependencies = { aws, request: handler, now: () => 1000, log: { error: (message) => logs.push(message) } };

try {
  await writeFile(cliPath, `
import { readFileSync, appendFileSync } from 'node:fs';
const [scenarioPath, tracePath, ...args] = process.argv.slice(2);
const scenario = JSON.parse(readFileSync(scenarioPath, 'utf8'));
appendFileSync(tracePath, JSON.stringify(args) + '\\n');
if (args[0] === 'sts') console.log(JSON.stringify({ Account: scenario.account }));
else if (args[1] === 'receive-message') {
  if (scenario.receiveFails) process.exit(2);
  console.log(JSON.stringify({ Messages: scenario.messages }));
} else if (args[1] === 'delete-message') {
  if (scenario.deleteFails) process.exit(3);
  console.log('{}');
} else process.exit(4);
`);

  for (const change of [
    { COMPUTE_LIFECYCLE_ACCOUNT_ID: "000000000000" }, { COMPUTE_LIFECYCLE_AWS_REGION: "eu-west-2" },
    { COMPUTE_LIFECYCLE_AWS_PROFILE: "" }, { COMPUTE_LIFECYCLE_RELAY_SECRET: "short" },
    { COMPUTE_LIFECYCLE_QUEUE_URL: `${env.COMPUTE_LIFECYCLE_QUEUE_URL}?other=true` },
    { COMPUTE_LIFECYCLE_RELAY_URL: "http://external.invalid/relay" },
    { COMPUTE_LIFECYCLE_RELAY_URL: "https://user:secret@example.invalid/relay" },
  ]) assert.throws(() => readConsumerConfig({ ...env, ...change }));

  await configure();
  await verifyConsumerAccount(config, aws);
  await consumeBatch(config, dependencies);
  let calls = await trace();
  assert.deepEqual(calls.map((args) => args.slice(0, 2)), [["sts", "get-caller-identity"], ["sqs", "receive-message"], ["sqs", "delete-message"]]);
  assert.equal(requests, 1); assert.equal(logs.length, 0);
  assert.equal(calls[1][calls[1].indexOf("--max-number-of-messages") + 1], "1", "serial delivery fits configured visibility window");
  assert.equal(calls[2][calls[2].indexOf("--receipt-handle") + 1], message.ReceiptHandle);
  for (const args of calls) {
    assert.equal(args[args.indexOf("--profile") + 1], config.profile);
    assert.equal(args[args.indexOf("--region") + 1], config.region);
    assert.equal(args.includes(config.secret), false, "relay secret never sent through CLI args");
  }

  for (const rejected of [400, 401, 404, 429, 500, 503, 302]) {
    await configure(); status = rejected;
    await consumeBatch(config, dependencies);
    assert.equal((await trace()).some((args) => args[1] === "delete-message"), false, `HTTP ${rejected} must retain message`);
    assert.equal(logs.length, 1);
  }
  status = 202; throwHttp = true; await configure();
  await consumeBatch(config, dependencies);
  assert.equal((await trace()).some((args) => args[1] === "delete-message"), false, "lost HTTP response cannot ACK");
  throwHttp = false;

  await configure({ account: "111111111111" });
  await assert.rejects(verifyConsumerAccount(config, aws), /another account/);
  assert.deepEqual((await trace()).map((args) => args.slice(0, 2)), [["sts", "get-caller-identity"]], "profile account mismatch refuses queue access");

  for (const invalid of [
    { ...message, Body: "not-json" }, { ...message, Body: "null" }, { ...message, Body: "x".repeat(256 * 1024 + 1) },
    { ...message, Body: JSON.stringify({ ...event, account: "111111111111" }) },
    { ...message, Body: JSON.stringify({ ...event, region: "eu-west-2" }) },
    { ...message, Body: JSON.stringify({ ...event, source: "custom" }) }, { Body: payload },
  ]) {
    await configure({ messages: [invalid] });
    await consumeBatch(config, dependencies);
    assert.equal(requests, 0); assert.equal((await trace()).some((args) => args[1] === "delete-message"), false);
  }

  await configure({ deleteFails: true });
  await consumeBatch(config, dependencies);
  assert.equal(requests, 1); assert.equal(logs.length, 1, "failed delete retains/redelivers already durable event");
  await configure();
  await consumeBatch(config, dependencies);
  assert.equal(requests, 1, "redelivery resends original event for API-side deduplication");
  await configure({ receiveFails: true });
  await assert.rejects(consumeBatch(config, dependencies));
  assert.equal(requests, 0); assert.equal((await trace()).some((args) => args[1] === "delete-message"), false);
  await configure({ messages: [{ ...message, Body: "invalid" }, message] });
  await consumeBatch(config, dependencies);
  assert.equal(requests, 1); assert.equal((await trace()).filter((args) => args[1] === "delete-message").length, 1, "one poisoned message does not block a later valid message");
  await assert.rejects(deliverMessage(config, message, { ...dependencies, request: async () => ({ ok: true, status: 302 }) }));
  assert.equal(received.every((body) => body.payload === payload), true);
  const probeEnv = { ...env, COMPUTE_LIFECYCLE_RELAY_URL: "http://127.0.0.1:1/api/internal/compute/lifecycle-events", COMPUTE_LIFECYCLE_PROBE_URL: "http://127.0.0.1:1/api/internal/compute/lifecycle-events/probe", COMPUTE_LIFECYCLE_CLUSTER_ARN: `arn:aws:ecs:${config.region}:${config.account}:cluster/fixture` };
  const probeConfig = readConsumerConfig(probeEnv);
  for (const change of [{ COMPUTE_LIFECYCLE_PROBE_URL: "https://other.invalid/api/internal/compute/lifecycle-events/probe" }, { COMPUTE_LIFECYCLE_CLUSTER_ARN: "" }, { COMPUTE_LIFECYCLE_PROBE_URL: `${probeEnv.COMPUTE_LIFECYCLE_PROBE_URL}?override=true` }]) assert.throws(() => readConsumerConfig({ ...probeEnv, ...change }));
  const probe = { ...event, source: "withvibe.lifecycle.probe", "detail-type": "WithVibe Lifecycle Transport Probe", detail: { clusterArn: probeConfig.clusterArn } };
  const probePayload = JSON.stringify(probe);
  const probeMessage = { ...message, Body: probePayload };
  let probeRequests = 0;
  const probeHandler = async (url, options) => {
    probeRequests++;
    assert.equal(String(url), probeConfig.probeEndpoint.href);
    const envelope = JSON.parse(options.body);
    assert.equal(envelope.payload, probePayload);
    assert.equal(envelope.signature, createHmac("sha256", config.secret).update(`1000.${probePayload}`).digest("hex"));
    return { ok: true, status: 202 };
  };
  await configure({ messages: [probeMessage] });
  await consumeBatch(probeConfig, { ...dependencies, request: probeHandler });
  assert.equal(probeRequests, 1); assert.equal((await trace()).filter((args) => args[1] === "delete-message").length, 1);
  await configure({ messages: [probeMessage] });
  await consumeBatch(probeConfig, { ...dependencies, request: async () => ({ ok: false, status: 503 }) });
  assert.equal((await trace()).some((args) => args[1] === "delete-message"), false, "probe ACK also requires durable HTTP success");
  for (const invalid of [{ ...probe, detail: { clusterArn: "foreign-cluster" } }, { ...probe, "detail-type": "ECS Task State Change" }, { ...probe, source: "custom" }]) {
    await configure({ messages: [{ ...message, Body: JSON.stringify(invalid) }] });
    await consumeBatch(probeConfig, { ...dependencies, request: async () => { throw new Error("invalid probe must not reach HTTP"); } });
    assert.equal((await trace()).some((args) => args[1] === "delete-message"), false);
  }
  await configure({ messages: [probeMessage] });
  await consumeBatch(config, dependencies);
  assert.equal(requests, 0, "probe disabled unless explicitly configured");
  console.log("ECS lifecycle consumer checks passed: fake CLI subprocess, exact signed HTTP envelope, durable 2xx ACK, no ACK on errors, account/region guard, poison retention, delete failure/redelivery (no network or credentials)");
} finally { await rm(fixture, { recursive: true, force: true }); }
