import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { Task } from "@aws-sdk/client-ecs";
import type { RuntimeIdentity } from "./runtime-observation";

const iso = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/)
  .refine((s) => Number.isFinite(Date.parse(s)));
const arn = z.string().min(1).max(2048);
export const lifecycleEventSchema = z.object({
  id: z.string().min(1).max(128),
  source: z.literal("aws.ecs"),
  "detail-type": z.literal("ECS Task State Change"),
  account: z.string().regex(/^\d{12}$/),
  region: z.string().regex(/^[a-z]{2}(?:-[a-z]+)+-\d$/),
  time: iso,
  resources: z.array(arn).max(10),
  detail: z.object({
    taskArn: arn,
    clusterArn: arn,
    taskDefinitionArn: arn,
    version: z.number().int().positive().max(2147483647),
    launchType: z.literal("FARGATE"),
    lastStatus: z.enum([
      "PROVISIONING",
      "PENDING",
      "ACTIVATING",
      "RUNNING",
      "DEACTIVATING",
      "STOPPING",
      "DEPROVISIONING",
      "STOPPED",
      "DELETED",
    ]),
    createdAt: iso.optional(),
    pullStartedAt: iso.optional(),
    startedAt: iso.optional(),
    stoppedAt: iso.optional(),
    cpu: z.string().regex(/^\d+$/).max(16).optional(),
    memory: z.string().regex(/^\d+$/).max(16).optional(),
  }),
});
export type LifecycleEvent = z.infer<typeof lifecycleEventSchema>;
export const digest = (payload: string) => createHash("sha256").update(payload).digest("hex");
export const eventKey = (event: LifecycleEvent) => `${event.account}:${event.region}:${event.id}`;

/** Operator relay signs EXACT original payload bytes, not JSON reserialization. */
export function authenticateRelay(body: unknown, secret: string | undefined, nowMs = Date.now()): string {
  const envelope = z
    .object({
      payload: z.string().max(256 * 1024),
      timestamp: z.string().regex(/^\d{13}$/),
      signature: z.string().regex(/^[a-f0-9]{64}$/),
    })
    .strict()
    .parse(body);
  if (!secret || Buffer.byteLength(secret) < 32) throw new Error("Lifecycle relay authentication unavailable");
  if (Math.abs(nowMs - Number(envelope.timestamp)) > 5 * 60_000) throw new Error("Expired relay signature");
  const expected = createHmac("sha256", secret).update(`${envelope.timestamp}.${envelope.payload}`).digest();
  if (!timingSafeEqual(expected, Buffer.from(envelope.signature, "hex"))) throw new Error("Invalid relay signature");
  return envelope.payload;
}

export function parseLifecycleEvent(payload: string): LifecycleEvent {
  const event = lifecycleEventSchema.parse(JSON.parse(payload));
  const prefix = `arn:aws:ecs:${event.region}:${event.account}:`;
  if (
    !event.detail.taskArn.startsWith(`${prefix}task/`) ||
    !event.detail.clusterArn.startsWith(`${prefix}cluster/`) ||
    !event.detail.taskDefinitionArn.startsWith(`${prefix}task-definition/`) ||
    !event.resources.includes(event.detail.taskArn)
  )
    throw new Error("Event ARN identity mismatch");
  const start = event.detail.startedAt && Date.parse(event.detail.startedAt);
  const stop = event.detail.stoppedAt && Date.parse(event.detail.stoppedAt);
  if (typeof start === "number" && typeof stop === "number" && stop < start)
    throw new Error("Invalid event chronology");
  return event;
}

export function validateEventIdentity(
  event: LifecycleEvent,
  intent: RuntimeIdentity & { taskDefinitionArn: string; taskArn: string | null },
  deploymentId: string
): void {
  const roleAccount = /^arn:aws:iam::(\d{12}):role\//.exec(intent.roleArn)?.[1];
  if (
    intent.deploymentId !== deploymentId ||
    event.account !== roleAccount ||
    event.region !== intent.region ||
    event.detail.clusterArn !== intent.clusterArn ||
    event.detail.taskDefinitionArn !== intent.taskDefinitionArn ||
    (intent.taskArn !== null && intent.taskArn !== event.detail.taskArn)
  ) {
    throw new Error("Event does not match durable launch identity");
  }
  if (intent.destination !== "byoc" && intent.destination !== "managed") throw new Error("Invalid launch destination");
}

export function eventTask(event: LifecycleEvent): Task {
  const detail = event.detail;
  return {
    taskArn: detail.taskArn,
    cpu: detail.cpu,
    memory: detail.memory,
    createdAt: detail.createdAt ? new Date(detail.createdAt) : undefined,
    pullStartedAt: detail.pullStartedAt ? new Date(detail.pullStartedAt) : undefined,
    startedAt: detail.startedAt ? new Date(detail.startedAt) : undefined,
    stoppedAt: detail.stoppedAt ? new Date(detail.stoppedAt) : undefined,
  };
}

export function eventNeedsReview(event: LifecycleEvent): boolean {
  return (
    (event.detail.lastStatus === "RUNNING" && !event.detail.startedAt) ||
    (["STOPPED", "DELETED"].includes(event.detail.lastStatus) && !event.detail.stoppedAt)
  );
}
