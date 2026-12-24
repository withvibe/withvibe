import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { MemoryDb } from "./check-support/memory-db";
import { authenticateRelay, eventKey, parseLifecycleEvent, validateEventIdentity } from "./lifecycle-event";
import { LifecycleInbox, retryEvent } from "./lifecycle-inbox";
import {
  LaunchJournal,
  canonicalJson,
  LAUNCH_REPLAY_WINDOW_MS,
  replayIsSafe,
  reliableLifecycleEnabled,
} from "./launch-journal";
import type { RuntimeIdentity } from "./runtime-observation";
import type { RunTaskCommandInput } from "@aws-sdk/client-ecs";
import { RuntimeRecorder } from "./runtime-recorder";

const account = "123456789012";
const prefix = `arn:aws:ecs:eu-west-1:${account}:`;
const taskArn = `${prefix}task/cluster/task-one`;
const definition = `${prefix}task-definition/unique-launch:1`;
const identity: RuntimeIdentity = {
  envId: "e1",
  workspaceId: "w1",
  deploymentId: "deploy",
  destination: "byoc",
  region: "eu-west-1",
  clusterArn: `${prefix}cluster/cluster`,
  roleArn: `arn:aws:iam::${account}:role/withvibe`,
  externalId: "external",
};
const request: RunTaskCommandInput = {
  cluster: identity.clusterArn,
  taskDefinition: definition,
  count: 1,
  launchType: "FARGATE",
};
const startedIso = new Date(Date.now() - 2 * 3600000).toISOString();
const stoppedIso = new Date(Date.now() - 3600000).toISOString();
const beforeStartIso = new Date(Date.now() - 3 * 3600000).toISOString();
const conflictIso = new Date(Date.now() - 90 * 60000).toISOString();
const evidenceIso = new Date(Date.now() - 10 * 60000).toISOString();
const event = (id: string, version: number, changes: Record<string, unknown> = {}) => ({
  id,
  source: "aws.ecs",
  "detail-type": "ECS Task State Change",
  account,
  region: identity.region,
  time: evidenceIso,
  resources: [taskArn],
  detail: {
    taskArn,
    clusterArn: identity.clusterArn,
    taskDefinitionArn: definition,
    launchType: "FARGATE",
    version,
    lastStatus: "RUNNING",
    startedAt: startedIso,
    ...changes,
  },
});

async function main() {
  const oldObservation = process.env.COMPUTE_RUNTIME_OBSERVATIONS_ENABLED;
  const oldReliable = process.env.COMPUTE_RELIABLE_LIFECYCLE_ENABLED;
  try {
    delete process.env.COMPUTE_RUNTIME_OBSERVATIONS_ENABLED;
    delete process.env.COMPUTE_RELIABLE_LIFECYCLE_ENABLED;
    assert.equal(reliableLifecycleEnabled(), false);
    process.env.COMPUTE_RELIABLE_LIFECYCLE_ENABLED = "true";
    assert.equal(reliableLifecycleEnabled(), false, "reliable mode requires observations too");
    process.env.COMPUTE_RUNTIME_OBSERVATIONS_ENABLED = "true";
    assert.equal(reliableLifecycleEnabled(), true);
    const payload = JSON.stringify(event("auth", 1));
    const secret = "test-only-relay-key-12345678901234567890";
    const timestamp = String(Date.now());
    const signature = createHmac("sha256", secret).update(`${timestamp}.${payload}`).digest("hex");
    assert.equal(authenticateRelay({ payload, timestamp, signature }, secret), payload);
    assert.throws(() => authenticateRelay({ payload: `${payload} `, timestamp, signature }, secret));
    assert.throws(() => authenticateRelay({ payload, timestamp, signature }, undefined));
    assert.throws(() => authenticateRelay({ payload, timestamp, signature }, secret, Number(timestamp) + 300001));
    assert.throws(() => parseLifecycleEvent(JSON.stringify({ ...event("bad-account", 1), account: "000000000000" })));
    assert.throws(() => parseLifecycleEvent(JSON.stringify(event("bad-date", 1, { startedAt: "yesterday" }))));
    assert.throws(() => parseLifecycleEvent(JSON.stringify(event("bad-order", 1, { stoppedAt: beforeStartIso }))));
    assert.throws(() =>
      validateEventIdentity(
        parseLifecycleEvent(payload),
        { ...identity, taskDefinitionArn: definition, taskArn: null },
        "other"
      )
    );
    assert.equal(canonicalJson({ b: 1, a: { y: 2, x: 3 } }), canonicalJson({ a: { x: 3, y: 2 }, b: 1 }));
    const now = new Date();
    assert.equal(replayIsSafe(new Date(now.getTime() - LAUNCH_REPLAY_WINDOW_MS + 1), now), true);
    assert.equal(replayIsSafe(new Date(now.getTime() - LAUNCH_REPLAY_WINDOW_MS), now), false);
    assert.equal(replayIsSafe(new Date(now.getTime() + 1), now), false);
    assert.equal(retryEvent(9, "failed").state, "review");

    const db = new MemoryDb();
    await db.client.env.create({ data: { id: "e1", workspaceId: "w1", deletedAt: null, containerStatus: "starting" } });
    const client = db.client as never;
    const accepted = new Map<string, string>();
    const tokens: string[] = [];
    let loseFirstResponse = true;
    const transport = async (_: RuntimeIdentity, input: RunTaskCommandInput) => {
      assert.equal(db.rows("computeLaunchIntent").length, 1, "intent exists before AWS call");
      const token = input.clientToken!;
      tokens.push(token);
      accepted.set(token, accepted.get(token) ?? taskArn);
      if (loseFirstResponse) {
        loseFirstResponse = false;
        throw new Error("lost response after AWS acceptance");
      }
      return { tasks: [{ taskArn: accepted.get(token) }], $metadata: {} };
    };
    const journal = new LaunchJournal(client, transport, "deploy");
    const generation = await journal.beginStart("e1");
    const id = await journal.prepare(identity, request, "public-cert", generation);
    await assert.rejects(() => journal.beginStart("e1"), /Active launch/);
    assert.equal(
      db.rows("computeEnvLifecycle")[0].generation,
      generation,
      "overlap cannot invalidate prepared generation"
    );
    await assert.rejects(
      () => journal.prepare(identity, { ...request, taskDefinition: `${definition}-other` }, "public-cert", generation),
      /Active launch/
    );
    await assert.rejects(() => journal.submit(id), /lost response/);
    assert.equal(db.rows("computeLaunchIntent")[0].state, "uncertain");
    await assert.rejects(() => journal.submit(id), /already claimed/);
    db.rows("computeLaunchIntent")[0].leaseUntil = new Date(0);
    const restarted = new LaunchJournal(client, transport, "deploy");
    await restarted.submit(id);
    assert.equal(tokens[0], tokens[1]);
    assert.equal(accepted.size, 1, "restart replay reuses original token and provider task");
    assert.equal(db.rows("computeLaunchIntent")[0].taskArn, taskArn);
    // Polling can bind authoritative facts after restart without creating a
    // task or relying on a caller-supplied env/workspace in the event.
    await restarted.observeProviderTask(identity, {
      taskArn,
      taskDefinitionArn: definition,
      startedAt: new Date(startedIso),
    });
    await assert.rejects(() =>
      restarted.observeProviderTask({ ...identity, workspaceId: "other" }, { taskArn, taskDefinitionArn: definition })
    );

    const inbox = new LifecycleInbox(client, "deploy");
    const stopped = JSON.stringify(event("stop", 3, { lastStatus: "STOPPED", stoppedAt: stoppedIso }));
    await Promise.all([inbox.ingest(stopped), inbox.ingest(stopped)]);
    assert.equal(db.rows("computeLifecycleEvent").length, 1);
    await assert.rejects(() => inbox.ingest(`${stopped} `), /reused/);
    // New worker after ingestion simulates restart between durable ack and work.
    const worker = new LifecycleInbox(client, "deploy");
    assert.equal(await worker.processOne(), true);
    assert.equal(db.rows("computeLaunchIntent")[0].activeEnvId, null);
    assert.equal(db.rows("computeLaunchIntent")[0].state, "complete");
    const start = JSON.stringify(event("late-start", 1));
    await inbox.ingest(start);
    await worker.processOne();
    const observation = db.rows("computeRuntimeObservation")[0];
    assert.equal(observation.stoppedAt.toISOString(), stoppedIso);
    assert.equal(observation.lastEventVersion, 3, "late older event does not regress lifecycle version");
    assert.equal(db.rows("computeLaunchIntent")[0].state, "complete");
    assert.equal(db.rows("computeRuntimeObservation").length, 1);

    // Same definition cannot bind another task or tenant/account/cluster.
    const foreignTask = event("foreign-task", 4, { taskArn: `${prefix}task/cluster/foreign` });
    foreignTask.resources = [foreignTask.detail.taskArn as string];
    await inbox.ingest(JSON.stringify(foreignTask));
    await worker.processOne();
    assert.equal(db.rows("computeLifecycleEvent").find((r) => r.id.endsWith("foreign-task"))!.state, "rejected");
    const unknown = event("unknown", 1, { taskDefinitionArn: `${prefix}task-definition/unknown:1` });
    await inbox.ingest(JSON.stringify(unknown));
    await worker.processOne();
    assert.equal(db.rows("computeLifecycleEvent").find((r) => r.id.endsWith("unknown"))!.attempts, 1);
    assert.equal(db.rows("computeRuntimeObservation").length, 1);

    // Missing timestamps are review cases, not replaced by event delivery time.
    const sparse = JSON.stringify(event("missing-stop", 4, { lastStatus: "STOPPED", stoppedAt: undefined }));
    await inbox.ingest(sparse);
    await worker.processOne();
    assert.equal(db.rows("computeLifecycleEvent").find((r) => r.id.endsWith("missing-stop"))!.state, "review");
    // Provider fact conflict rolls back facts and leaves a retryable event.
    await inbox.ingest(JSON.stringify(event("conflict", 5, { startedAt: conflictIso })));
    await assert.rejects(() => worker.processOne(), /Conflicting/);
    assert.equal(db.rows("computeRuntimeObservation")[0].startedAt.toISOString(), startedIso);
    const conflict = db.rows("computeLifecycleEvent").find((r) => r.id.endsWith("conflict"))!;
    assert.equal(conflict.state, "pending");
    assert.equal(conflict.attempts, 1);
    assert.ok(conflict.nextAttemptAt > new Date());
    assert.ok(db.rawStatements.some((s) => s.includes("SKIP LOCKED")));

    const failures = new MemoryDb();
    await failures.client.env.create({
      data: { id: "e1", workspaceId: "w1", deletedAt: null, containerStatus: "starting" },
    });
    const failureJournal = new LaunchJournal(
      failures.client as never,
      async () => ({ failures: [{ reason: "capacity" }], $metadata: {} }),
      "deploy"
    );
    const failureId = await failureJournal.prepare(identity, request, "public", await failureJournal.beginStart("e1"));
    await failureJournal.submit(failureId);
    assert.equal(failures.rows("computeLaunchIntent")[0].state, "failed");
    assert.equal(failures.rows("computeLaunchIntent")[0].activeEnvId, null);
    await assert.rejects(() => failureJournal.prepare({ ...identity, destination: "managed" }, request, "public", 1));
    // Never replay after AWS's safe idempotency window, or silently modify
    // parameters after persistence. Neither path may call the provider.
    const expired = new MemoryDb();
    await expired.client.env.create({
      data: { id: "e1", workspaceId: "w1", deletedAt: null, containerStatus: "starting" },
    });
    let sends = 0;
    const expiryJournal = new LaunchJournal(
      expired.client as never,
      async () => {
        sends++;
        return { $metadata: {} };
      },
      "deploy"
    );
    const expiryId = await expiryJournal.prepare(identity, request, "public", await expiryJournal.beginStart("e1"));
    expired.rows("computeLaunchIntent")[0].firstSubmittedAt = new Date(Date.now() - LAUNCH_REPLAY_WINDOW_MS);
    await assert.rejects(() => expiryJournal.submit(expiryId), /operator reconciliation/);
    assert.equal(expired.rows("computeLaunchIntent")[0].state, "review");
    assert.equal(sends, 0);
    const cancelled = new MemoryDb();
    await cancelled.client.env.create({
      data: { id: "e1", workspaceId: "w1", deletedAt: null, containerStatus: "starting" },
    });
    const cancelJournal = new LaunchJournal(
      cancelled.client as never,
      async () => {
        sends++;
        return { $metadata: {} };
      },
      "deploy"
    );
    const cancelGeneration = await cancelJournal.beginStart("e1");
    const cancelId = await cancelJournal.prepare(identity, request, "public", cancelGeneration);
    await cancelJournal.requestStop("e1");
    await assert.rejects(() => cancelJournal.submit(cancelId), /cancelled/);
    await assert.rejects(
      () =>
        cancelJournal.prepare(
          identity,
          { ...request, taskDefinition: `${definition}-new` },
          "public",
          cancelGeneration
        ),
      /cancelled/
    );
    assert.equal(await cancelJournal.publishRunning(cancelId), false);
    assert.equal(sends, 0, "durable stop fences retry, old prepare and final running publication");
    const corrupt = new MemoryDb();
    await corrupt.client.env.create({
      data: { id: "e1", workspaceId: "w1", deletedAt: null, containerStatus: "starting" },
    });
    const corruptJournal = new LaunchJournal(
      corrupt.client as never,
      async () => {
        sends++;
        return { $metadata: {} };
      },
      "deploy"
    );
    const corruptId = await corruptJournal.prepare(identity, request, "public", await corruptJournal.beginStart("e1"));
    corrupt.rows("computeLaunchIntent")[0].runInput.launchType = "EC2";
    await assert.rejects(() => corruptJournal.submit(corruptId), /corrupted/);
    assert.equal(sends, 0);
    // Explicit failed-before-running terminal event has no invented RUNNING
    // timestamp: it remains reviewable and measured duration stays zero.
    const failedStartInbox = new LifecycleInbox(failures.client as never, "deploy");
    await failedStartInbox.ingest(
      JSON.stringify(
        event("failed-before-running", 2, { lastStatus: "STOPPED", startedAt: undefined, stoppedAt: stoppedIso })
      )
    );
    await failedStartInbox.processOne();
    assert.equal(failures.rows("computeRuntimeObservation")[0].startedAt, null);
    assert.equal(failures.rows("computeLifecycleEvent")[0].state, "review");
    // Old event delivery must neither clear disappearance uncertainty nor
    // make the provider evidence timestamp fresh.
    const oldInbox = new LifecycleInbox(expired.client as never, "deploy");
    await oldInbox.ingest(JSON.stringify(event("old-running", 1)));
    await oldInbox.processOne();
    await new RuntimeRecorder(expired.client as never).markUnresolved(taskArn);
    await oldInbox.ingest(JSON.stringify(event("old-sparse", 2, { lastStatus: "PENDING", startedAt: undefined })));
    await oldInbox.processOne();
    assert.ok(expired.rows("computeRuntimeObservation")[0].unresolvedSince);
    assert.equal(expired.rows("computeRuntimeObservation")[0].lastVerifiedAt.toISOString(), evidenceIso);
    assert.equal(eventKey(parseLifecycleEvent(stopped)), `${account}:eu-west-1:stop`);
    console.log(
      "Lifecycle authentication, identity, durable inbox, ordering, retries and launch journal checks passed."
    );
  } finally {
    if (oldObservation === undefined) delete process.env.COMPUTE_RUNTIME_OBSERVATIONS_ENABLED;
    else process.env.COMPUTE_RUNTIME_OBSERVATIONS_ENABLED = oldObservation;
    if (oldReliable === undefined) delete process.env.COMPUTE_RELIABLE_LIFECYCLE_ENABLED;
    else process.env.COMPUTE_RELIABLE_LIFECYCLE_ENABLED = oldReliable;
  }
}
void main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
