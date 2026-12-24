import type { Prisma, PrismaClient } from "@withvibe/db";
import { RuntimeRecorder } from "./runtime-recorder";
import {
  digest,
  eventKey,
  eventNeedsReview,
  eventTask,
  lifecycleEventSchema,
  parseLifecycleEvent,
  validateEventIdentity,
} from "./lifecycle-event";

type Client = InstanceType<typeof PrismaClient>;
export class LifecycleInbox {
  constructor(
    private readonly db: Client,
    private readonly deployment: string
  ) {}

  /** Called only AFTER authenticating the operator relay. Ack after DB commit. */
  async ingest(payload: string) {
    const event = parseLifecycleEvent(payload);
    const id = eventKey(event);
    const payloadHash = digest(payload);
    await this.db.computeLifecycleEvent.createMany({
      skipDuplicates: true,
      data: {
        id,
        payloadHash,
        taskArn: event.detail.taskArn,
        providerVersion: event.detail.version,
        payload: event as Prisma.InputJsonValue,
      },
    });
    const row = await this.db.computeLifecycleEvent.findUniqueOrThrow({ where: { id } });
    if (row.payloadHash !== payloadHash) throw new Error("Provider event ID reused with different payload");
    return { id, state: row.state };
  }

  async processOne(): Promise<boolean> {
    let claimed: string | null = null;
    try {
      return await this.db.$transaction(
        async (tx) => {
          const due = await tx.$queryRaw<
            { id: string }[]
          >`SELECT "id" FROM "ComputeLifecycleEvent" WHERE "state" = 'pending' AND "nextAttemptAt" <= ${new Date()} ORDER BY "receivedAt", "id" LIMIT 1 FOR UPDATE SKIP LOCKED`;
          if (!due.length) return false;
          claimed = due[0].id;
          const row = await tx.computeLifecycleEvent.findUniqueOrThrow({ where: { id: claimed } });
          const event = lifecycleEventSchema.parse(row.payload);
          // Each launch registers its own immutable task-definition revision.
          // Event-provided env/workspace/destination fields are never trusted.
          const intent = await tx.computeLaunchIntent.findUnique({
            where: { taskDefinitionArn: event.detail.taskDefinitionArn },
          });
          if (!intent) {
            await tx.computeLifecycleEvent.update({
              where: { id: row.id },
              data: retryEvent(row.attempts, "Unknown launch identity; awaiting journal or operator review"),
            });
            return true;
          }
          await tx.$queryRaw`SELECT "id" FROM "ComputeLaunchIntent" WHERE "id" = ${intent.id} FOR UPDATE`;
          const current = await tx.computeLaunchIntent.findUniqueOrThrow({ where: { id: intent.id } });
          try {
            validateEventIdentity(event, current, this.deployment);
          } catch {
            await tx.computeLifecycleEvent.update({
              where: { id: row.id },
              data: { state: "rejected", attempts: { increment: 1 }, lastError: "Durable launch identity mismatch" },
            });
            return true;
          }
          const recorder = new RuntimeRecorder(tx);
          await recorder.observe(current, eventTask(event), new Date(event.time), false);
          const observed = await tx.computeRuntimeObservation.findUniqueOrThrow({
            where: { taskArn: event.detail.taskArn },
          });
          // Sparse terminal events are retained for review, never completed by
          // substituting delivery time. A failed-before-running task can be
          // reviewed as zero runtime; no payment code consumes this inbox yet.
          const review =
            eventNeedsReview(event) ||
            (["STOPPED", "DELETED"].includes(event.detail.lastStatus) && !observed.startedAt);
          if (review) {
            await tx.computeRuntimeObservation.update({
              where: { taskArn: observed.taskArn },
              data: { unresolvedSince: observed.unresolvedSince ?? new Date() },
            });
          } else if (observed.startedAt && observed.stoppedAt) {
            await tx.computeRuntimeObservation.update({
              where: { taskArn: observed.taskArn },
              data: { unresolvedSince: null },
            });
          }
          await tx.computeRuntimeObservation.updateMany({
            where: { taskArn: observed.taskArn, lastEventVersion: { lt: event.detail.version } },
            data: { lastEventVersion: event.detail.version },
          });
          // Late RUNNING events can fill missing start, but cannot reopen a
          // task already known stopped or re-acquire its active launch slot.
          await tx.computeLaunchIntent.update({
            where: { id: current.id },
            data: {
              taskArn: observed.taskArn,
              state: observed.stoppedAt ? "complete" : current.cancelRequestedAt ? "cancelling" : "submitted",
              ...(observed.stoppedAt ? { activeEnvId: null } : {}),
              leaseUntil: null,
            },
          });
          await tx.computeLifecycleEvent.update({
            where: { id: row.id },
            data: {
              state: review ? "review" : "processed",
              attempts: { increment: 1 },
              processedAt: review ? null : new Date(),
              lastError: review ? "Missing lifecycle timestamps; requires provider evidence/replay" : null,
            },
          });
          return true;
        },
        { timeout: 15_000 }
      );
    } catch (err) {
      // A rolled-back transaction leaves the event pending. Backoff is itself
      // persisted so restart/replica retry cannot turn into a hot loop.
      if (claimed) {
        const row = await this.db.computeLifecycleEvent.findUnique({ where: { id: claimed } });
        if (row?.state === "pending")
          await this.db.computeLifecycleEvent.updateMany({
            where: { id: claimed, state: "pending", attempts: row.attempts },
            data: retryEvent(row.attempts, "Processing failed; provider facts were not committed"),
          });
      }
      throw err;
    }
  }
}

export function retryEvent(attempts: number, error: string) {
  return {
    state: attempts >= 9 ? "review" : "pending",
    attempts: { increment: 1 },
    lastError: error,
    nextAttemptAt: new Date(Date.now() + Math.min(3_600_000, 1000 * 2 ** Math.min(attempts, 12))),
  };
}
