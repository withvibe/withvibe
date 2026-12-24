import type { RegisterTaskDefinitionCommandInput } from "@aws-sdk/client-ecs";
import type { ManagedFargateGrant } from "./managed-fargate-admission";

/** Execution resources come from the immutable admission grant, never Compose hints. */
export function bindManagedFargateResources(
  task: Partial<Pick<RegisterTaskDefinitionCommandInput, "cpu" | "memory" | "containerDefinitions">>,
  grant?: ManagedFargateGrant
) {
  if (!grant) return;
  if (
    !Number.isSafeInteger(grant.cpu) ||
    !Number.isSafeInteger(grant.memoryMiB) ||
    grant.cpu <= 0 ||
    grant.memoryMiB <= 0
  )
    throw new Error("Invalid admitted managed resources");
  task.cpu = String(grant.cpu);
  task.memory = String(grant.memoryMiB);
  const containers = task.containerDefinitions ?? [];
  if (
    containers.some((container) =>
      [container.cpu, container.memory, container.memoryReservation].some(
        (value) => value !== undefined && (!Number.isSafeInteger(value) || value < 0)
      )
    )
  )
    throw new Error("Invalid Compose container resources for managed size");
  if (
    containers.some(
      (container) =>
        (container.cpu ?? 0) > grant.cpu ||
        (container.memory ?? 0) > grant.memoryMiB ||
        (container.memoryReservation ?? 0) > grant.memoryMiB
    )
  )
    throw new Error("Compose container resources exceed the admitted managed size");
  if (
    containers.reduce((sum, container) => sum + (container.cpu ?? 0), 0) > grant.cpu ||
    containers.reduce((sum, container) => sum + (container.memoryReservation ?? container.memory ?? 0), 0) >
      grant.memoryMiB
  )
    throw new Error("Compose aggregate container resources exceed the admitted managed size");
}
