/**
 * Env.containerStatus is a plain String column — this is its closed set,
 * shared by both drivers (local Docker and Fargate) and every reader.
 */
export const ContainerStatus = {
  Starting: "starting",
  Building: "building",
  Running: "running",
  Stopping: "stopping",
  Stopped: "stopped",
  Error: "error",
} as const;
export type ContainerStatus = (typeof ContainerStatus)[keyof typeof ContainerStatus];
