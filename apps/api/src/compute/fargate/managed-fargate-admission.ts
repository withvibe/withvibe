/** Neutral compute seam. Commercial Cloud supplies the provider; OSS has none. */
export const MANAGED_FARGATE_ADMISSION = Symbol("MANAGED_FARGATE_ADMISSION");
export interface ManagedFargateGrant {
  reservationId: string;
  sizeId: string;
  cpu: number;
  memoryMiB: number;
  rateSnapshot: unknown;
}
export interface ManagedFargateAdmission {
  optionsFor(workspaceId: string): Promise<unknown>;
  validateCreate(workspaceId: string, sizeId: string): Promise<void>;
  usage(workspaceId: string, envId?: string): Promise<unknown>;
  /** Checks launch prerequisites without a second reservation while rebuild's old task runs. */
  preflight(input: { envId: string; operation: "start" | "rebuild" }): Promise<void>;
  verifyOperator(workspaceId: string): Promise<unknown>;
  admit(input: { envId: string; operation: "start" | "rebuild" }): Promise<ManagedFargateGrant>;
  /** Only called before a launch intent exists; never release uncertain accepted compute. */
  cancelBeforeLaunch(input: { reservationId: string }): Promise<void>;
}
