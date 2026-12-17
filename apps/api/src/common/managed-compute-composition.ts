import type { Provider } from "@nestjs/common";
import { MANAGED_FARGATE_ADMISSION } from "../compute/fargate/managed-fargate-admission";

/** Never evaluate commercial code in an OSS process. */
export function managedComputeProviders(env = process.env): Provider[] {
  if (env.CLOUD_MANAGED_COMPUTE_ENABLED !== "true") return [];
  if (env.SAAS_MODE !== "true") throw new Error("Managed compute requires explicit Cloud composition");
  // Conditional synchronous registration keeps commercial modules unevaluated
  // in OSS; Nest reads this provider list while defining the compute module.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { ManagedAdmissionService } = require("../cloud/billing/managed-admission.service");
  return [ManagedAdmissionService, { provide: MANAGED_FARGATE_ADMISSION, useExisting: ManagedAdmissionService }];
}
